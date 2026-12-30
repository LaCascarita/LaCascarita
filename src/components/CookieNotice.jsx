import { useState, useEffect } from 'react'

const STORAGE_KEY = 'lc_cookie_notice'

const CookieNotice = () => {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    try {
      if (!localStorage.getItem(STORAGE_KEY)) setVisible(true)
    } catch (e) {
      setVisible(true)
    }
  }, [])

  const accept = () => {
    try {
      localStorage.setItem(STORAGE_KEY, '1')
    } catch (e) { /* sin storage disponible */ }
    setVisible(false)
  }

  if (!visible) return null

  return (
    <div className="fixed bottom-0 left-0 right-0 z-50 p-3 sm:p-4">
      <div className="max-w-3xl mx-auto bg-slate-800/95 backdrop-blur border border-slate-600 rounded-xl px-4 py-3 sm:px-5 sm:py-4 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-2xl">
        <p className="text-slate-300 text-xs sm:text-sm text-center sm:text-left">
          Usamos cookies técnicas necesarias para mantener tu sesión y hacer funcionar la app. No usamos cookies de publicidad ni rastreo.{' '}
          <a href="/privacidad.pdf" target="_blank" rel="noopener noreferrer" className="text-emerald-400 hover:text-emerald-300 underline">
            Más información
          </a>
        </p>
        <button
          onClick={accept}
          className="shrink-0 bg-emerald-500 hover:bg-emerald-600 text-white text-sm font-semibold px-5 py-2 rounded-lg transition-colors"
        >
          Entendido
        </button>
      </div>
    </div>
  )
}

export default CookieNotice
