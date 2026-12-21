import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles.css'

// A virtual keyboard can shrink only the visual viewport (not the layout viewport or dvh).
const viewport = window.visualViewport
if (viewport) {
  const fit = () => {
    if (viewport.scale === 1 && viewport.height < window.innerHeight) {
      document.documentElement.style.setProperty('--app-height', `${viewport.height}px`)
    } else document.documentElement.style.removeProperty('--app-height')
  }
  viewport.addEventListener('resize', fit)
  fit()
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
