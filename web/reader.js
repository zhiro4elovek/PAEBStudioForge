// Keep DOM offsets so highlighting also works across inline Markdown elements.
export function passages(root) {
  const selection = getSelection()
  const range = selection.rangeCount && !selection.isCollapsed &&
    root.contains(selection.getRangeAt(0).commonAncestorContainer) ? selection.getRangeAt(0) : null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const blocks = []
  for (let n; (n = walker.nextNode());) {
    if (n.parentElement.closest('button,script,style,.sent,[hidden]') || (range && !range.intersectsNode(n))) continue
    const start = range?.startContainer === n ? range.startOffset : 0
    const end = range?.endContainer === n ? range.endOffset : n.length
    if (end <= start) continue
    const owner = n.parentElement.closest('p,li,h1,h2,h3,h4,h5,h6,pre,td,th,div')
    let block = blocks.at(-1)
    if (block?.owner !== owner || !block) {
      block = { owner, text: '', nodes: [] }
      blocks.push(block)
    }
    block.nodes.push({ n, start, offset: block.text.length })
    block.text += n.data.slice(start,end)
  }
  const parts = []
  const segmenter = new Intl.Segmenter('ru', { granularity: 'sentence' })
  for (const { text, nodes } of blocks) {
    let cursor = 0
    function point(i) {
      while (cursor + 1 < nodes.length && nodes[cursor+1].offset <= i) cursor++
      const { n, start, offset } = nodes[cursor]
      return [n, start + i - offset]
    }
    for (const { segment, index } of segmenter.segment(text)) {
      for (let i = 0; i < segment.length;) {
        let end = Math.min(i + 320, segment.length)
        if (end < segment.length) {
          const space = segment.lastIndexOf(' ', end)
          if (space > i) end = space
          else if (/[\ud800-\udbff]/.test(segment[end-1])) end--
        }
        const phrase = segment.slice(i,end).trim()
        if (/[\p{L}\p{N}]/u.test(phrase)) {
          const mark = new Range()
          mark.setStart(...point(index+i))
          mark.setEnd(...point(index+end-1).map((v,k) => k ? v+1 : v))
          parts.push({ text: phrase, mark })
        }
        i = end
      }
    }
  }
  return parts
}

export function mountReader(api, toast) {
  const bar = document.createElement('div')
  bar.id = 'reader'
  bar.hidden = true
  bar.innerHTML = '<span role="status"></span><button title="Пауза"></button><button title="Остановить"><i class="i-square"></i></button><select aria-label="Скорость чтения"></select>'
  document.body.append(bar)
  bar.insertAdjacentHTML('beforeend', '<label><i class="i-volume-2"></i><input type="range" min="0" max="100" aria-label="Громкость чтения"><span></span></label>')
  const [status, pause, stop, speed, level] = bar.children
  const volume = level.querySelector('input')
  volume.value = localStorage.getItem('readerVolume') ?? '100'
  function displayVolume() {
    level.lastElementChild.textContent = volume.value + '%'
    volume.setAttribute('aria-valuetext', volume.value + '%')
  }
  displayVolume()
  for (const v of [0.5,0.75,1,1.25,1.5,1.75,2]) speed.add(new Option(v+'×',v))
  speed.value = '1'
  let active
  volume.oninput = () => {
    displayVolume()
    if (active) active.gain.gain.setTargetAtTime(volume.valueAsNumber / 100, active.context.currentTime, 0.008)
    localStorage.setItem('readerVolume', volume.value)
  }
  speed.onchange = () => { if (active?.source) active.source.playbackRate.value = Number(speed.value) }
  function finish() {
    active?.resolve?.()
    active?.context.close()
    active = null
    CSS.highlights?.delete('reading')
    bar.hidden = true
  }
  stop.onclick = finish
  window.addEventListener('pagehide',finish)
  function showPause(paused) {
    pause.title = paused ? 'Продолжить' : 'Пауза'
    pause.innerHTML = paused ? '<i class="i-play"></i>' : '<i class="i-pause"></i>'
  }
  pause.onclick = () => {
    const s = active
    s.paused = !s.paused
    showPause(s.paused)
    const action = s.paused ? s.context.suspend() : s.context.resume()
    action.catch(e => fail(s,e))
  }
  function fail(s,e) {
    if (active !== s) return
    finish()
    toast(e.message)
  }
  async function read(root) {
    finish()
    const parts = passages(root)
    if (!parts.length) return toast('Нет текста для чтения')
    const context = new AudioContext()
    const gain = context.createGain()
    gain.gain.value = volume.valueAsNumber / 100
    gain.connect(context.destination)
    const s = active = { context, root, gain }
    bar.hidden = false
    showPause(false)
    status.textContent = 'Загрузка голоса…'
    try {
      await context.resume()
      const request = i => api('read-aloud', { text: parts[i].text }).catch(error => ({error}))
      if (active !== s) return
      let pending = request(0)
      for (let i = 0; i < parts.length; i++) {
        const { pcm, rate, error } = await pending
        if (s !== active) return
        if (error) throw error
        if (i+1 < parts.length) pending = request(i+1)
        const bytes = Uint8Array.from(atob(pcm), c => c.charCodeAt(0))
        const data = new Int16Array(bytes.buffer)
        if (!data.length) continue
        const buffer = context.createBuffer(1,data.length,rate)
        const out = buffer.getChannelData(0)
        for (let k=0;k<data.length;k++) out[k] = data[k]/32768
        const src = context.createBufferSource()
        src.buffer = buffer
        src.connect(gain)
        s.source = src
        src.playbackRate.value = Number(speed.value)
        status.textContent = (i+1)+' / '+parts.length
        if (CSS.highlights) CSS.highlights.set('reading',new Highlight(parts[i].mark))
        await new Promise(resolve => {
          s.resolve = src.onended = resolve
          src.start()
        })
        if (s !== active) return
      }
      finish()
    } catch (e) { fail(s,e) }
  }
  function attach(root,button) {
    if (!button) {
      button = document.createElement('button')
      button.type = 'button'
      button.className = 'listen'
      button.innerHTML = '<i class="i-volume-2"></i>'
      root.append(button)
    }
    button.hidden = false
    button.title = 'Прочитать выделение или весь текст'
    button.onmousedown = e => e.preventDefault()
    button.onclick = () => read(root).catch(e => toast(e.message))
  }
  return { attach, close(root) { if (root.contains(active?.root ?? null)) finish() } }
}
