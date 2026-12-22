const DEFAULT_SETTINGS = {
  includeDescription: true,
  maxRows: 10,
}

const includeEl = document.getElementById('includeDescription')
const maxRowsEl = document.getElementById('maxRows')
const maxRowsRow = document.getElementById('maxRowsRow')
const decEl = document.getElementById('maxRowsDec')
const incEl = document.getElementById('maxRowsInc')
const statusEl = document.getElementById('status')

const readMaxRows = () => Math.max(0, Math.floor(Number(maxRowsEl.value)) || 0)

const sync = () => {
  const disabled = !includeEl.checked
  maxRowsEl.disabled = disabled
  incEl.disabled = disabled
  decEl.disabled = disabled || readMaxRows() === 0
  maxRowsRow.setAttribute('aria-disabled', String(disabled))
}

let statusTimer
const showSaved = () => {
  statusEl.textContent = '✓ Saved'
  statusEl.classList.add('show')
  clearTimeout(statusTimer)
  statusTimer = setTimeout(() => statusEl.classList.remove('show'), 1200)
}

const save = async () => {
  const maxRows = readMaxRows()
  maxRowsEl.value = maxRows
  await chrome.storage.sync.set({
    includeDescription: includeEl.checked,
    maxRows,
  })
  sync()
  showSaved()
}

const step = (delta) => {
  maxRowsEl.value = Math.max(0, readMaxRows() + delta)
  save()
}

const init = async () => {
  const settings = await chrome.storage.sync.get(DEFAULT_SETTINGS)
  includeEl.checked = settings.includeDescription
  maxRowsEl.value = settings.maxRows
  sync()
  includeEl.addEventListener('change', save)
  maxRowsEl.addEventListener('change', save)
  decEl.addEventListener('click', () => step(-1))
  incEl.addEventListener('click', () => step(1))
}

init()
