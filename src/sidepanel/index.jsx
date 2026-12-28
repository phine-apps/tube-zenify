import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import '../index.css'

const uiLang = chrome?.i18n?.getUILanguage?.()
if (uiLang && typeof document !== 'undefined') {
  document.documentElement.lang = uiLang
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
