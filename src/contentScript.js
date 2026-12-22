const DEFAULT_SETTINGS = {
  includeDescription: true,
  maxRows: 10, // 0 = no limit
}

const loadSettings = async () => {
  try {
    const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS)
    return {...DEFAULT_SETTINGS, ...stored}
  } catch {
    return DEFAULT_SETTINGS
  }
}

const BTN_ATTR = 'data-pr-slack-copy'
const STACK_BTN_ATTR = 'data-pr-slack-stack-copy'
const prPathRegex = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/
// Any PR sub-page (conversation, files, commits...), where the stack modal can open
const prAnyPathRegex = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/

let scheduled = false

function schedule() {
  if (scheduled) return
  scheduled = true
  requestAnimationFrame(() => {
    scheduled = false
    ensureButton()
    ensureStackButton()
  })
}

function ensureButton() {
  const existing = document.querySelector(`[${BTN_ATTR}]`)
  if (!prPathRegex.test(window.location.pathname)) {
    existing?.remove()
    return
  }
  if (existing) return
  try {
    createCopyBtn()
  } catch {
    // Header not rendered yet; the next mutation or navigation event retries.
  }
}

function mount() {
  // Observe the root, not body: Turbo swaps out document.body on navigation,
  // which would leave an observer attached to the old, detached body.
  new MutationObserver(schedule).observe(document.documentElement, {childList: true, subtree: true})
  for (const evt of ['turbo:render', 'turbo:load', 'popstate']) {
    document.addEventListener(evt, schedule)
    window.addEventListener(evt, schedule)
  }
  // Safety net for re-renders that happen without any event we listen to
  setInterval(schedule, 1000)
  schedule()
}

mount()

const BLOCK_SELECTOR = 'p,li,div,h1,h2,h3,h4,h5,h6,pre,blockquote,td,th,summary,details,ul,ol'
const BLOCK_TAGS = new Set(BLOCK_SELECTOR.toUpperCase().split(','))

// Keep whitespace outside the markers, since Slack won't format `* text *`
const wrap = (marker, text) => {
  const [, lead, core, trail] = text.match(/^(\s*)([\s\S]*?)(\s*)$/)
  return core ? `${lead}${marker}${core}${marker}${trail}` : text
}

// Slack has no table markup, so render tables as an aligned monospace block
const tableToText = (table) => {
  const rows = Array.from(table.querySelectorAll('tr')).map(tr =>
    Array.from(tr.cells).map(cell => cell.textContent.replace(/\s+/g, ' ').trim())
  )
  if (!rows.length) return ''
  const cols = Math.max(...rows.map(r => r.length))
  const widths = Array.from({length: cols}, (_, i) =>
    Math.max(...rows.map(r => [...(r[i] ?? '')].length), 3)
  )
  const fmt = (r) => widths
    .map((w, i) => (r[i] ?? '') + ' '.repeat(w - [...(r[i] ?? '')].length))
    .join(' | ')
    .trimEnd()
  const hasHeader = !!table.querySelector('th')
  const lines = rows.map(fmt)
  if (hasHeader) lines.splice(1, 0, widths.map(w => '-'.repeat(w)).join('-|-'))
  return lines.join('\n')
}

const typeToMd = (item) => {
  const {text, type} = item
  if (/^H[1-6]$/.test(type)) {
    return `*${'#'.repeat(parseInt(type[1]))} ${text.trim()}*`
  }

  switch(type) {
    case 'CODE': {
      if (item.isCodeBlock) return ['```', text.replace(/\n+$/, ''), '```'].join('\n')
      return wrap('`', text)
    }
    case 'EM': return wrap('_', text)
    case 'DEL': return wrap('~', text)
    case 'STRONG': return wrap('*', text)
    case 'A': return `[${text}](${item.href})`
    default: return text
  }
}

const formatRepoHeader = (org, repo) => `_${org} / ${repo}_`
const formatPrHeader = ({title, id, url}) => `*[${title}  #${id}](${url})*`

/**
 * @param {Object} props
 * @param {string} props.url
 * @param {string} props.title
 * @param {HTMLElement | null} props.comment
 * @param {number} props.maxRows
 */
const formatMessage = ({
  url,
  title,
  comment,
  maxRows,
}) => {
  const [_, org, repo, id] = new URL(url).pathname.match(prPathRegex)

  const repoHeader = formatRepoHeader(org, repo)
  const prHeader = formatPrHeader({title, id, url})

  if (!comment) {
    return [repoHeader, '', prHeader].join('\n')
  }

  const nodeTree = comment.cloneNode(true)

  // Replace tables with a code block so they go through the code block path
  for (const table of Array.from(nodeTree.querySelectorAll('table')).reverse()) {
    const pre = document.createElement('pre')
    const code = document.createElement('code')
    code.textContent = tableToText(table)
    pre.appendChild(code)
    table.replaceWith(pre)
  }

  const nodes = [nodeTree]

  const isBlock = (n) => n.nodeType === Node.ELEMENT_NODE && (BLOCK_TAGS.has(n.nodeName) || n.nodeName === 'BR')

  // Collapse whitespace, dropping it only where it sits next to block boundaries
  while (nodes.length) {
    const node = nodes.pop()
    if (node.nodeType == Node.TEXT_NODE) {
      if (node.parentElement?.closest('pre')) continue
      node.nodeValue = node.nodeValue.replace(/\s+/g, ' ')
      if (node.nodeValue === '' || (node.nodeValue === ' ' && (
        !node.previousSibling || !node.nextSibling ||
        isBlock(node.previousSibling) || isBlock(node.nextSibling)
      ))) {
        node.parentNode.removeChild(node)
        continue
      }
    } else {
      nodes.push(...node.childNodes)
    }
  }

  const start = nodeTree
  let current = start.firstChild
  let prev
  let depth = 0
  let dIdx = {}
  let brCount = 0
  const listStack = []
  const parsed = []

  const listTags = ['UL', 'OL']

  // Convert to workable format
  while(current !== start) {
    if (current.nodeType === Node.TEXT_NODE) {
      const obj = {
        text: current.nodeValue,
        type: current.parentNode.nodeName,
      }

      if (current.parentNode.nodeName === 'CODE') {
        obj.isCodeBlock = current.parentNode.parentNode.nodeName === 'PRE'
      }

      if (depth > 0) {
        obj.depth = depth
        obj.index = dIdx[depth]
        obj.listType = listStack[listStack.length - 1]
        if (current.parentNode.firstChild &&
          (current.parentNode.firstChild.nodeName === 'INPUT' ||
          current.parentNode.firstChild.nextSibling?.nodeName === 'INPUT')
        ) {
          obj.checked = current.parentNode.firstChild.checked ?? current.parentNode.firstChild.nextSibling?.checked
        }
      }
      obj.group = depth > 0
        ? current.parentElement.closest('li')
        : current.parentElement.closest(BLOCK_SELECTOR)
      obj.br = brCount
      if (current.parentNode.nodeName === 'A') {
        obj.href = current.parentNode.href
      }

      parsed.push(obj)
    }

    // Traversed up to parent from child
    if (prev && prev.parentNode === current) {
      if (listTags.includes(current.nodeName)) {
        listStack.pop()
        depth--
      }
      prev = current
      current = current.nextSibling || current.parentNode
    } else {
      // Traversed to child or sibling
      if (listTags.includes(current.nodeName)) {
        listStack.push(current.nodeName)
        depth++
        dIdx[depth] = 0
      } else if (current.nodeName === 'LI') {
        dIdx[depth]++
      } else if (current.nodeName === 'BR') {
        brCount++
      }
      prev = current
      current = current.firstChild || current.nextSibling || current.parentNode
    }
  }

  // Merge inline pieces (text, code, links...) that belong to the same block into one line
  const lines = []
  for (const item of parsed) {
    const last = lines[lines.length - 1]
    const md = typeToMd(item)
    if (last && !item.isCodeBlock && !last.item.isCodeBlock &&
      last.item.group === item.group && last.item.br === item.br) {
      last.text += md
    } else {
      lines.push({item, text: md})
    }
  }

  // Convert to Slack markup text
  const parts = []
  for (const {item, text} of lines) {
    const content = text.trim()
    if (!content) continue
    if (!item.depth) {
      parts.push(content)
    } else {
      const marker = item.listType === 'OL' ? `${item.index}. ` : '- '
      let padding = '    '.repeat(item.depth - 1) + marker
      if (typeof item.checked !== 'undefined') {
        padding += item.checked ? '☒ ' : '☐ '
      }
      parts.push(`${padding}${content}`)
    }
  }
  const isLong = maxRows > 0 && parts.length > maxRows
  const trimmed = isLong ? [...parts.slice(0, maxRows), '...'] : parts
  const description = trimmed.join('\n').split('\n').map(l => `> ${l}`).join('\n')

  return [
    repoHeader,
    '',
    prHeader,
    description
  ].join('\n')
}

const titleToText = (el) => {
  let out = ''
  for (const node of el.childNodes) {
    if (node.nodeType === Node.ELEMENT_NODE && node.nodeName === 'CODE') {
      out += `\`${node.textContent}\``
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      out += titleToText(node)
    } else {
      out += node.textContent
    }
  }
  return out
}

const getTitle = () => {
  const el =
    document.body.querySelector('h1[data-component="PH_Title"]')?.firstElementChild ??
    document.body.querySelector('[data-component="TitleArea"] h1 .markdown-title') ??
    document.body.querySelector('[data-component="TitleArea"] h1 span') ??
    document.body.querySelector('bdi.markdown-title')

  if (!el) throw new Error('PR title not found')
  return titleToText(el).trim()
}

// Where the PR description lives, newest layout first
const DESCRIPTION_SELECTORS = [
  // React conversation page (shared with the React issue viewer)
  '[data-testid="issue-body-viewer"] [data-testid="markdown-body"]',
  '[data-testid="issue-body"] [data-testid="markdown-body"]',
  '#issue-body-viewer .markdown-body',
  // Classic server-rendered page
  'div[id^="pullrequest-"] div.comment-body',
  '.js-command-palette-pull-body .comment-body',
]

// Current React PR page: the description card's buttons (edit, reactions)
// carry "pull_requests.description.*" telemetry ids. Walk up from one of them
// to the nearest ancestor holding the rendered markdown.
const DESCRIPTION_HOOK_SELECTOR = '[data-telemetry-action^="pull_requests.description."]'

const findReactDescription = () => {
  for (const hook of document.body.querySelectorAll(DESCRIPTION_HOOK_SELECTOR)) {
    for (let node = hook.parentElement; node && node !== document.body; node = node.parentElement) {
      const body = node.querySelector('.markdown-body')
      if (body) return body
    }
  }
  // Fallback: the region labelled by the visually hidden "Description" heading
  for (const region of document.body.querySelectorAll('[aria-labelledby]')) {
    const label = document.getElementById(region.getAttribute('aria-labelledby'))
    if (label?.textContent.trim() === 'Description') {
      const body = region.querySelector('.markdown-body')
      if (body) return body
    }
  }
  return null
}

const getDescription = () => {
  const comment = findReactDescription() ?? DESCRIPTION_SELECTORS
    .map(sel => document.body.querySelector(sel))
    .find(Boolean)
  if (!comment || /^no description provided\.?$/i.test(comment.textContent.trim())) {
    return null
  }
  return comment
}

const fallbackCopy = (text) => {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  const ok = document.execCommand('copy')
  ta.remove()
  if (!ok) throw new Error('execCommand copy failed')
}

const copyText = async (text) => {
  try {
    await window.navigator.clipboard.writeText(text)
  } catch {
    fallbackCopy(text)
  }
}

async function getContent() {
  const url = window.location.origin + window.location.pathname.replace(/\/$/, '')
  const settings = await loadSettings()
  const message = formatMessage({
    url,
    title: getTitle(),
    comment: settings.includeDescription ? getDescription() : null,
    maxRows: settings.maxRows,
  })
  await copyText(message)
}

const PR_LABEL = 'Copy PR as Slack message'

/**
 * Icon button that copies on click and animates its result.
 * @param {Object} opts
 * @param {string} opts.attr marker attribute, used to find the button again
 * @param {string} opts.label accessible label / tooltip
 * @param {() => Promise<void>} opts.onCopy
 * @param {HTMLElement | null} [opts.refButton] button to borrow styling from
 * @param {string} [opts.fallbackClass] class to use when there is no refButton
 */
const buildIconCopyBtn = ({attr, label, onCopy, refButton, fallbackClass = 'btn-octicon'}) => {
  injectIconBtnStyles()
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.setAttribute(attr, '')
  btn.setAttribute(ICON_BTN_ATTR, '')
  styleLikeButton(btn, refButton, fallbackClass)
  btn.setAttribute('aria-label', label)
  btn.title = label
  btn.style.flexShrink = '0'
  btn.style.alignSelf = 'center'

  let resetTimer
  const setState = (state) => {
    btn.setAttribute('data-state', state)
    btn.replaceChildren(buildIcon({idle: 'copy', success: 'check', error: 'x'}[state]))
    btn.setAttribute('aria-label', {idle: label, success: 'Copied!', error: 'Copy failed'}[state])
  }
  btn.replaceChildren(buildIcon('copy'))

  btn.addEventListener('click', async (e) => {
    e.stopPropagation()
    clearTimeout(resetTimer)
    try {
      await onCopy()
      setState('success')
    } catch (error) {
      console.error('PR Slack copy failed', error)
      setState('error')
    }
    resetTimer = setTimeout(() => setState('idle'), 1500)
  })
  return btn
}

const createCopyBtn = () => {
  try {
    reactCreate()
  } catch (error) {
    legacyCreate()
  }
}

const legacyCreate = () => {
  const cont = document.body.querySelector('div.gh-header-actions')
  const editBtnClassName = cont.querySelector('button[aria-label*="Edit"]').className
  const className = editBtnClassName.split(' ').filter(c => !c.includes('edit')).join(' ')
  cont.prepend(buildIconCopyBtn({attr: BTN_ATTR, label: PR_LABEL, onCopy: getContent, fallbackClass: className}))
}

const reactCreate = () => {
  const cont = document.body.querySelector('div[data-component="PH_Actions"]')
  const sibling = Array.from(cont.querySelectorAll('button')).at(-1)
  // Match the neighbouring (bordered) header button, squared up for an icon
  const btn = buildIconCopyBtn({attr: BTN_ATTR, label: PR_LABEL, onCopy: getContent, refButton: sibling})
  btn.style.paddingInline = '0'
  btn.style.aspectRatio = '1'
  sibling.parentElement.prepend(btn)
}

// ---------------------------------------------------------------------------
// Stack modal: copy every PR of a stacked PR set as one Slack message
// ---------------------------------------------------------------------------

// Stable hooks in GitHub's stack overlay (telemetry/data-component attributes,
// not generated class names)
const STACK_CLOSE_SELECTOR = 'button[data-telemetry-action="pull_requests.stack.close"]'
const STACK_TITLE_LINK_SELECTOR = 'a[href*="/stack/"]'
const OVERLAY_SELECTOR = '[data-component="AnchoredOverlay"], [data-component="Overlay"], [role="dialog"]'

/**
 * Collect the PRs linked from the stack overlay, deduped by number. The overlay
 * lists the top of the stack first; this returns them bottom-up (the PR on the
 * base branch first), the order they'd be reviewed and merged. Only links to
 * the same repo count.
 * @returns {{id: string, url: string, title: string}[]}
 */
const getStackPrs = (container, org, repo) => {
  const prs = new Map()
  for (const a of container.querySelectorAll('a[href*="/pull/"]')) {
    let link
    try { link = new URL(a.href, window.location.origin) } catch { continue }
    if (link.origin !== window.location.origin) continue
    const m = link.pathname.match(prAnyPathRegex)
    if (!m || m[1].toLowerCase() !== org.toLowerCase() || m[2].toLowerCase() !== repo.toLowerCase()) continue
    const id = m[3]
    if (prs.has(id)) continue
    // The item label holds just the title; the rest of the link also has
    // a "#722 · branch-name" description we don't want.
    const label = a.querySelector('[data-component="ActionList.Item.Label"]')
    const title = cleanStackTitle(titleToText(label ?? a), id)
    prs.set(id, {id, url: `${window.location.origin}/${m[1]}/${m[2]}/pull/${id}`, title: title || `PR #${id}`})
  }
  return Array.from(prs.values()).reverse()
}

const cleanStackTitle = (text, id) => text
  .replace(new RegExp(`#${id}\\b`, 'g'), '')
  .replace(/\s+/g, ' ')
  .trim()

const formatStackMessage = ({org, repo, prs}) => [
  formatRepoHeader(org, repo),
  '',
  ...prs.map(formatPrHeader),
].join('\n')

// The overlay around `el`, or failing that its smallest ancestor holding PR links
const findStackContainer = (el) => {
  const overlay = el.closest(OVERLAY_SELECTOR)
  if (overlay) return overlay
  let node = el.parentElement
  while (node && !node.querySelector('a[href*="/pull/"]')) node = node.parentElement
  return node
}

// Icons are built with createElementNS rather than innerHTML so no HTML parsing
// sinks are involved.
const SVG_NS = 'http://www.w3.org/2000/svg'
const ICONS = {
  // lucide "copy"
  copy: [
    ['rect', {width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2}],
    ['path', {d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'}],
  ],
  // lucide "check"
  check: [['path', {d: 'M20 6 9 17l-5-5'}]],
  // lucide "x"
  x: [['path', {d: 'M18 6 6 18'}], ['path', {d: 'm6 6 12 12'}]],
}

const buildIcon = (name) => {
  const svg = document.createElementNS(SVG_NS, 'svg')
  const attrs = {
    width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v)
  for (const [tag, shapeAttrs] of ICONS[name]) {
    const el = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(shapeAttrs)) el.setAttribute(k, v)
    svg.appendChild(el)
  }
  svg.setAttribute('data-icon', name)
  return svg
}

const ICON_BTN_ATTR = 'data-pr-slack-icon-btn'
const STYLE_ID = 'pr-slack-icon-btn-style'
const injectIconBtnStyles = () => {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
    [${ICON_BTN_ATTR}] { position: relative; }
    [${ICON_BTN_ATTR}] { display: inline-flex; align-items: center; justify-content: center; }
    [${ICON_BTN_ATTR}] svg { display: block; }
    [${ICON_BTN_ATTR}][data-state="success"] { color: var(--fgColor-success, #1a7f37); }
    [${ICON_BTN_ATTR}][data-state="error"] { color: var(--fgColor-danger, #d1242f); }
    [${ICON_BTN_ATTR}][data-state="success"] svg { animation: pr-slack-pop 400ms cubic-bezier(.34,1.56,.64,1); }
    [${ICON_BTN_ATTR}][data-state="success"] svg path { stroke-dasharray: 24; stroke-dashoffset: 24; animation: pr-slack-draw 300ms 80ms ease-out forwards; }
    [${ICON_BTN_ATTR}][data-state="success"]::after {
      content: ''; position: absolute; inset: 0; border-radius: inherit; pointer-events: none;
      box-shadow: 0 0 0 0 var(--fgColor-success, #1a7f37); animation: pr-slack-ring 600ms ease-out;
    }
    [${ICON_BTN_ATTR}][data-state="error"] svg { animation: pr-slack-shake 400ms ease-in-out; }
    [${ICON_BTN_ATTR}][data-state="idle"] svg { animation: pr-slack-fade 200ms ease-out; }
    @keyframes pr-slack-pop { 0% { transform: scale(.4) rotate(-15deg); opacity: 0; } 100% { transform: scale(1) rotate(0); opacity: 1; } }
    @keyframes pr-slack-draw { to { stroke-dashoffset: 0; } }
    @keyframes pr-slack-ring { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--fgColor-success, #1a7f37) 45%, transparent); } 100% { box-shadow: 0 0 0 8px transparent; } }
    @keyframes pr-slack-shake { 0%, 100% { transform: translateX(0); } 20%, 60% { transform: translateX(-3px); } 40%, 80% { transform: translateX(3px); } }
    @keyframes pr-slack-fade { from { transform: scale(.7); opacity: 0; } to { transform: scale(1); opacity: 1; } }
    @media (prefers-reduced-motion: reduce) {
      [${ICON_BTN_ATTR}] svg, [${ICON_BTN_ATTR}] svg path, [${ICON_BTN_ATTR}]::after { animation: none !important; stroke-dashoffset: 0 !important; }
    }
  `
  document.head.appendChild(style)
}

// Borrow a nearby GitHub button's styling (Primer encodes size/variant in
// data attributes); fall back to a global class when there is none.
const styleLikeButton = (btn, ref, fallbackClass) => {
  if (!ref) {
    btn.className = fallbackClass
    return
  }
  btn.className = ref.className
  for (const attr of ['data-component', 'data-size', 'data-variant']) {
    if (ref.hasAttribute(attr)) btn.setAttribute(attr, ref.getAttribute(attr))
  }
}

const STACK_LABEL = 'Copy stack as Slack message'

const buildStackBtn = (container, org, repo, refButton) => buildIconCopyBtn({
  attr: STACK_BTN_ATTR,
  label: STACK_LABEL,
  refButton,
  onCopy: async () => {
    // Re-read at click time, in case the list changed since mounting
    const prs = getStackPrs(container, org, repo)
    if (!prs.length) throw new Error('No PRs found in stack overlay')
    await copyText(formatStackMessage({org, repo, prs}))
  },
})

function ensureStackButton() {
  const m = window.location.pathname.match(prAnyPathRegex)
  if (!m) return
  const [, org, repo] = m

  // Preferred anchor: the overlay's close button. Its parent is the header's
  // action group ("More options" + close), so the button goes at its start.
  const closeButtons = document.querySelectorAll(STACK_CLOSE_SELECTOR)
  for (const close of closeButtons) {
    const container = findStackContainer(close)
    if (!container || container.querySelector(`[${ICON_BTN_ATTR}]`)) continue
    const btn = buildStackBtn(container, org, repo, close)
    close.parentElement.prepend(btn)
  }
  if (closeButtons.length) return

  // Fallback if the telemetry hook goes away: the "Stack #N" title link
  for (const titleLink of document.querySelectorAll(STACK_TITLE_LINK_SELECTOR)) {
    if (!/\/stack\/\d+\/?$/.test(titleLink.pathname)) continue
    const container = titleLink.closest(OVERLAY_SELECTOR)
    if (!container || container.querySelector(`[${ICON_BTN_ATTR}]`)) continue
    // Header = the highest ancestor of the title that doesn't hold the PR list
    let header = titleLink
    while (header.parentElement && header.parentElement !== container &&
      !header.parentElement.querySelector('a[href*="/pull/"]')) {
      header = header.parentElement
    }
    const btn = buildStackBtn(container, org, repo, container.querySelector('button[data-component="IconButton"]'))
    btn.style.marginLeft = 'auto'
    header.append(btn)
  }
}
