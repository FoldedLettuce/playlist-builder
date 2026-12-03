// Dark by default. The choice is remembered per browser. Loaded in <head> so the page never flashes light.
(function () {
  const KEY = 'pb-theme'
  const root = document.documentElement
  let theme = 'dark'
  try { if (localStorage.getItem(KEY) === 'light') theme = 'light' } catch (e) {}
  root.setAttribute('data-theme', theme)

  document.addEventListener('DOMContentLoaded', () => {
    let btn = document.getElementById('themeBtn')
    if (!btn) {
      btn = document.createElement('button')
      btn.id = 'themeBtn'
      btn.type = 'button'
      btn.className = 'btn btn-sm btn-secondary theme-float'
      document.body.appendChild(btn)
    }
    const label = () => { btn.textContent = theme === 'dark' ? '☀ Light' : '☾ Dark' }
    label()
    btn.addEventListener('click', () => {
      theme = theme === 'dark' ? 'light' : 'dark'
      root.setAttribute('data-theme', theme)
      try { localStorage.setItem(KEY, theme) } catch (e) {}
      label()
    })
  })
})()
