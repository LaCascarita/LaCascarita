import { useState, useEffect, useRef } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import DashboardCard from '../components/DashboardCard'
import StatCard from '../components/StatCard'
import WalletSection from '../components/WalletSection'
import { apiFetch } from '../utils/api'
import { getPushState, subscribeToPush, unsubscribeFromPush } from '../utils/push'
import Footer from '../components/Footer'
import { PageSkeleton, TableSkeleton, CardSkeleton, ErrorState } from '../components/Skeletons'

const Dashboard = () => {
  const navigate = useNavigate()
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  const [activeSection, setActiveSection] = useState('overview')
  const [balance, setBalance] = useState(0)
  const [transactions, setTransactions] = useState([])
  const [participations, setParticipations] = useState([])
  const [upcomingMatches, setUpcomingMatches] = useState([])
  const [walletLoading, setWalletLoading] = useState(false)
  const [showUserMenu, setShowUserMenu] = useState(false)
  const [ranking, setRanking] = useState([])
  const [myRanking, setMyRanking] = useState(null)
  const [rankingLoading, setRankingLoading] = useState(false)
  const [rankingError, setRankingError] = useState(false)
  const [statsError, setStatsError] = useState(false)
  const [walletError, setWalletError] = useState(false)
  const [stats, setStats] = useState(null)
  const [statsLoading, setStatsLoading] = useState(false)
  const speiPollRef = useRef(null)
  const [speiInfo, setSpeiInfo] = useState(null)
  const [speiCredited, setSpeiCredited] = useState(false)
  const [speiNotified, setSpeiNotified] = useState(false)
  const [copiedField, setCopiedField] = useState(null)
  const [pushState, setPushState] = useState(null)
  const [pushLoading, setPushLoading] = useState(false)

  useEffect(() => {
    // Si el permiso sigue concedido pero la suscripcion murio (expiro o se
    // limpio en el servidor), se renueva sola sin molestar al usuario.
    getPushState().then(async (state) => {
      if (state === 'unsubscribed' && Notification.permission === 'granted') {
        try { state = await subscribeToPush() } catch (e) { /* se intentara en la proxima visita */ }
      }
      setPushState(state)
    }).catch(() => setPushState('unsubscribed'))
  }, [])

  const handleTogglePush = async () => {
    setPushLoading(true)
    try {
      const next = pushState === 'subscribed'
        ? await unsubscribeFromPush()
        : await subscribeToPush()
      setPushState(next)
    } catch (e) {
      console.error('push toggle error:', e)
    } finally {
      setPushLoading(false)
    }
  }

  const copyToClipboard = async (text, field) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedField(field)
      setTimeout(() => setCopiedField(null), 2000)
    } catch (e) {
      // sin portapapeles disponible
    }
  }

  useEffect(() => () => clearInterval(speiPollRef.current), [])

  // Intercepta el boton "atras" del navegador: empuja una entrada guardia al
  // historial y al detectar el retroceso pregunta si quiere cerrar sesion.
  useEffect(() => {
    window.history.pushState({ lcBackGuard: true }, '')
    const onPopState = async () => {
      if (window.confirm('¿Quieres cerrar sesión y salir de tu cuenta?')) {
        try {
          const apiUrl = import.meta.env.VITE_API_URL || window.location.origin
          await fetch(`${apiUrl}/api/logout`, { method: 'POST', credentials: 'include' })
        } catch (e) { /* continuar al login de todos modos */ }
        navigate('/login')
      } else {
        window.history.pushState({ lcBackGuard: true }, '')
        navigate('/dashboard', { replace: true })
      }
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])


  const totalPrizes = participations
    .filter(p => parseFloat(p.prize_amount) > 0 && p.prize_status !== 'none')
    .reduce((sum, p) => sum + parseFloat(p.prize_amount), 0)

  const formatPrize = (amount) => {
    return amount.toLocaleString('es-MX', { style: 'currency', currency: 'MXN', minimumFractionDigits: 0 })
  }

  const [bagPrizes, setBagPrizes] = useState([])
  const [bagsLoading, setBagsLoading] = useState(true)
  const [bagsError, setBagsError] = useState(false)

  const formatCurrency = (amount) => {
    return new Intl.NumberFormat('es-MX', {
      style: 'currency',
      currency: 'MXN',
      minimumFractionDigits: 0,
      maximumFractionDigits: 0
    }).format(amount || 0)
  }

  const fetchBalanceData = async () => {
    try {
      setWalletLoading(true)
      setWalletError(false)
      const response = await apiFetch('/api/balance')
      if (response.ok) {
        const data = await response.json()
        setBalance(data.balance)
        setTransactions(data.transactions || [])
        setParticipations(data.participations || [])
      } else {
        setWalletError(true)
      }
    } catch (error) {
      console.error('Error al cargar saldo:', error)
      setWalletError(true)
    } finally {
      setWalletLoading(false)
    }
  }

  const fetchBagPrizes = async () => {
    try {
      setBagsLoading(true)
      setBagsError(false)
      const response = await apiFetch('/api/football/bag-prizes')
      if (response.ok) {
        const data = await response.json()
        setBagPrizes(data || [])
      } else {
        setBagsError(true)
      }
    } catch (error) {
      console.error('Error al cargar bolsas:', error)
      setBagsError(true)
    } finally {
      setBagsLoading(false)
    }
  }

  const fetchRanking = async () => {
    try {
      setRankingLoading(true)
      setRankingError(false)
      const response = await apiFetch('/api/ranking')
      if (response.ok) {
        const data = await response.json()
        setRanking(data.ranking || [])
        setMyRanking(data.currentUser || null)
      } else {
        setRankingError(true)
      }
    } catch (error) {
      console.error('Error al cargar ranking:', error)
      setRankingError(true)
    } finally {
      setRankingLoading(false)
    }
  }

  const fetchStats = async () => {
    try {
      setStatsLoading(true)
      setStatsError(false)
      const response = await apiFetch('/api/me/stats')
      if (response.ok) {
        const data = await response.json()
        setStats(data)
      } else {
        setStatsError(true)
      }
    } catch (error) {
      console.error('Error al cargar estadísticas:', error)
      setStatsError(true)
    } finally {
      setStatsLoading(false)
    }
  }

  useEffect(() => {
    const getUser = async () => {
      try {
        const response = await apiFetch('/api/me')

        if (response.ok) {
          const data = await response.json()
          setUser(data.user)
          setBalance(data.user.balance || 0)
          fetchBalanceData()
          fetchRanking()
          fetchStats()
        } else {
          // Si no está autenticado, redirigir al login
          navigate('/login')
        }
      } catch (error) {
        console.error('Error al obtener usuario:', error)
        navigate('/login')
      }
      setLoading(false)
    }

    const fetchUpcomingMatches = async () => {
      try {
        const response = await apiFetch('/api/football/upcoming-matches')
        if (response.ok) {
          const data = await response.json()
          setUpcomingMatches(data || [])
        }
      } catch (error) {
        console.error('Error al cargar proximos partidos:', error)
      }
    }

    getUser()
    fetchUpcomingMatches()
    fetchBagPrizes()
  }, [])

  const handleLogout = async () => {
    try {
      const apiUrl = import.meta.env.VITE_API_URL || window.location.origin
      await fetch(`${apiUrl}/api/logout`, {
        method: 'POST',
        credentials: 'include'
      })
    } catch (error) {
      console.error('Error al hacer logout:', error)
    }
    navigate('/')
  }

  const handleDeposit = async ({ amount, method }) => {
    try {
      setWalletLoading(true)
      const endpoint = method === 'mercadopago' ? '/api/payments/deposit' : '/api/payments/spei-manual'
      const response = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount })
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Error al crear pago')

      if (method === 'mercadopago' && data.init_point) {
        window.location.href = data.init_point
      } else {
        setSpeiCredited(false)
        setSpeiNotified(false)
        setSpeiInfo(data)

        // Polling: esperar la acreditacion sin refrescar la pagina (max 10 min)
        const balanceBefore = balance
        const startedAt = Date.now()
        clearInterval(speiPollRef.current)
        speiPollRef.current = setInterval(async () => {
          try {
            const r = await apiFetch('/api/balance')
            if (!r.ok) return
            const d = await r.json()
            const credited = d.balance !== balanceBefore
            if (credited || Date.now() - startedAt > 10 * 60 * 1000) {
              clearInterval(speiPollRef.current)
              setBalance(d.balance)
              setTransactions(d.transactions || [])
              setParticipations(d.participations || [])
              if (credited) setSpeiCredited(true)
            }
          } catch (e) {
            // Reintentar en el siguiente intervalo
          }
        }, 8000)
      }
    } catch (error) {
      alert('Error: ' + error.message)
    } finally {
      setWalletLoading(false)
    }
  }

  const handleSpeiNotify = async () => {
    if (!speiInfo?.payment_id) return
    try {
      const response = await apiFetch('/api/payments/spei-notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payment_id: speiInfo.payment_id })
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Error al notificar')
      setSpeiNotified(true)
    } catch (error) {
      alert('Error: ' + error.message)
    }
  }

  const handleWithdraw = async ({ amount, bank_name, account_number, clabe, card_holder, rfc }) => {
    try {
      setWalletLoading(true)
      const response = await apiFetch('/api/withdrawals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount, bank_name, account_number, clabe, card_holder, rfc })
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Error al solicitar retiro')
      alert(data.message || 'Retiro enviado a tu banco. Puede tardar unos minutos en reflejarse.')
      refreshBalance()
    } catch (error) {
      alert('Error: ' + error.message)
    } finally {
      setWalletLoading(false)
    }
  }

  const refreshBalance = fetchBalanceData

  if (loading) {
    return (
      <PageSkeleton />
    )
  }

  return (
    <div className="min-h-screen bg-[#0B0B0B] p-4 sm:p-6">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <div className="flex flex-col sm:flex-row items-center justify-between mb-6 sm:mb-8 gap-4">
          <div className="text-center sm:text-left">
            <h1 className="flex items-center justify-center sm:justify-start gap-3 text-2xl sm:text-3xl font-bold text-white">
              <img src="/logo_cascarita.svg" alt="La Cascarita" className="h-12 w-12 sm:h-14 sm:w-14" />
              <span className="flex flex-col leading-tight text-left">
                <span className="tracking-widest">LA CASCARITA</span>
                <span className="text-emerald-400 tracking-widest text-[0.5em] font-semibold">TU QUINIELA DE FUTBOL</span>
              </span>
            </h1>
            <p className="text-slate-400 mt-1">Panel Principal</p>
          </div>
          <div className="flex items-center gap-4">
            <div className="relative">
              <button
                onClick={() => setShowUserMenu(!showUserMenu)}
                className="flex items-center gap-2 bg-white/10 hover:bg-white/20 text-white px-4 py-2 rounded-lg transition-all border border-white/20"
              >
                <span className="font-semibold">{user?.username}</span>
                <span className="text-slate-400 text-xs">▾</span>
              </button>
              {showUserMenu && (
                <div className="absolute left-1/2 -translate-x-1/2 sm:left-auto sm:translate-x-0 sm:right-0 mt-2 w-48 bg-slate-800 border border-white/20 rounded-lg shadow-lg overflow-hidden z-50">
                  <button
                    onClick={() => { setActiveSection('wallet'); setShowUserMenu(false) }}
                    className="w-full text-left px-4 py-2 text-sm text-slate-300 hover:bg-white/10 transition-colors"
                  >
                    Recargar / Retirar
                  </button>
                  <button
                    onClick={() => { setActiveSection('history'); setShowUserMenu(false) }}
                    className="w-full text-left px-4 py-2 text-sm text-slate-300 hover:bg-white/10 transition-colors"
                  >
                    Historial
                  </button>
                  <button
                    onClick={() => { setShowUserMenu(false); handleLogout() }}
                    className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-white/10 transition-colors border-t border-white/10"
                  >
                    Cerrar Sesión
                  </button>
                </div>
              )}
            </div>
            {/* Saldo del Usuario */}
            <div className="bg-emerald-500/20 border border-emerald-500/30 rounded-lg px-4 py-2">
              <p className="text-slate-400 text-xs">Saldo Disponible</p>
              <p className="text-emerald-400 font-bold text-lg">
                ${balance.toFixed(2)}
              </p>
            </div>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="flex flex-wrap gap-2 mb-6 sm:mb-8">
          {[
            { id: 'overview', label: 'Resumen' }
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveSection(tab.id)}
              className={`px-4 py-2 rounded-lg transition-all text-sm sm:text-base ${
                activeSection === tab.id
                  ? 'bg-emerald-500 text-white'
                  : 'bg-white/10 text-slate-300 hover:bg-white/20'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Bolsas Actuales - Movido al inicio */}
        {activeSection === 'overview' && (
        <div className="bg-white/10 backdrop-blur-lg rounded-xl p-4 sm:p-6 border border-white/20 mb-6 sm:mb-8">
          <h3 className="text-lg sm:text-xl font-semibold text-white mb-4">💰 Quinielas Actuales</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {bagsLoading ? (
              <>
                <CardSkeleton />
                <CardSkeleton />
                <CardSkeleton />
              </>
            ) : bagsError ? (
              <div className="col-span-full">
                <ErrorState message="No se pudieron cargar las quinielas." onRetry={fetchBagPrizes} />
              </div>
            ) : bagPrizes.length === 0 ? (
              <div className="col-span-full text-center text-slate-400 py-4">
                No hay quinielas activas por el momento
              </div>
            ) : (
              bagPrizes.map((bag) => {
                const styles = {
                  media_semana: { route: '/media-semana' },
                  fin_de_semana: { route: '/fin-de-semana' },
                  dominical: { route: '/dominical' }
                }
                const style = styles[bag.type] || styles.media_semana
                const pending = !bag.jornada_id
                const cardClasses = 'bg-slate-800/60 hover:bg-slate-700/60 border-slate-700'
                const content = (
                  <>
                    <p className="text-slate-400 text-sm mb-1">
                      {bag.label}
                      {bag.jornada_status === 'inactive' && (
                        <span className="ml-2 text-red-400 text-xs font-semibold">🔒 Cerrada</span>
                      )}
                    </p>
                    <p className="text-slate-300 text-xs mb-1">Premio 1er lugar</p>
                    <p className="text-xl sm:text-2xl font-bold text-emerald-400">
                      {formatCurrency(bag.first_place_prize)}
                    </p>
                    <p className="text-slate-400 text-xs mt-2">
                      {pending
                        ? 'Partidos por definir'
                        : `${bag.participants_count} participante${bag.participants_count !== 1 ? 's' : ''} · ${bag.matches_count} partido${bag.matches_count !== 1 ? 's' : ''}`}
                    </p>
                  </>
                )
                return pending ? (
                  <div key={bag.type} className={`${cardClasses} rounded-lg p-4 border opacity-60`}>
                    {content}
                  </div>
                ) : (
                  <Link
                    key={bag.type}
                    to={style.route}
                    className={`${cardClasses} rounded-lg p-4 border transition-all cursor-pointer`}
                  >
                    {content}
                  </Link>
                )
              })
            )}
          </div>
        </div>
        )}

        {/* Content based on active section */}
        {activeSection === 'overview' && (
          <>
            {pushState && (
              <div className="bg-slate-800/50 border border-slate-700 rounded-lg px-4 py-2.5 mb-4 sm:mb-6 flex items-center justify-between gap-3">
                <p className="text-slate-300 text-xs sm:text-sm truncate">
                  🔔 {pushState === 'denied'
                    ? 'Notificaciones bloqueadas en tu navegador'
                    : pushState === 'subscribed'
                      ? 'Notificaciones activas'
                      : pushState === 'unsupported'
                        ? 'Instala la app para recibir avisos'
                        : 'Activa avisos de quinielas y premios'}
                </p>
                {(pushState === 'unsubscribed' || pushState === 'subscribed') && (
                  <button
                    onClick={handleTogglePush}
                    disabled={pushLoading}
                    className={`shrink-0 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                      pushState === 'subscribed'
                        ? 'bg-slate-700 hover:bg-slate-600 text-slate-200'
                        : 'bg-emerald-500 hover:bg-emerald-600 text-white'
                    } disabled:opacity-50`}
                  >
                    {pushLoading ? '...' : pushState === 'subscribed' ? 'Desactivar' : 'Activar'}
                  </button>
                )}
              </div>
            )}

            {/* Stats Overview */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6 mb-6 sm:mb-8">
              <DashboardCard
                title="Mis Participaciones"
                value={participations.length}
                subtitle="Quinielas jugadas"
                icon="🎯"
                color="emerald"
                onClick={() => setActiveSection('participations')}
              />
              <DashboardCard
                title="Mis Premios"
                value={formatPrize(totalPrizes)}
                subtitle="Ganancias totales"
                icon="🏆"
                color="orange"
                onClick={() => setActiveSection('prizes')}
              />
              <DashboardCard
                title="Mi Ranking"
                value={`#${myRanking?.pos || '-'}`}
                subtitle={`${myRanking?.points || 0} puntos`}
                icon="📊"
                color="blue"
                onClick={() => setActiveSection('ranking')}
              />
              <DashboardCard
                title="Mi Precisión"
                value={`${stats?.globalAccuracy ?? 0}%`}
                subtitle="Aciertos promedio"
                icon="🎯"
                color="purple"
                onClick={() => setActiveSection('stats')}
              />
            </div>

          </>
        )}

        {activeSection === 'participations' && (
          <WalletSection
            defaultTab="participations"
            balance={balance}
            transactions={transactions}
            participations={participations}
            walletLoading={walletLoading}
            walletError={walletError}
            onDeposit={handleDeposit}
            onWithdraw={handleWithdraw}
            onRefresh={refreshBalance}
          />
        )}

        {activeSection === 'prizes' && (
          <div className="bg-white/10 backdrop-blur-lg rounded-xl p-4 sm:p-6 border border-white/20">
            <h3 className="text-lg sm:text-xl font-semibold text-white mb-4">🏆 Mis Premios</h3>
            <p className="text-slate-400 mb-6">Historial de tus ganancias y estado de pagos.</p>
            
            <div className="space-y-4">
              {participations.filter(p => parseFloat(p.prize_amount) > 0).length === 0 ? (
                <p className="text-slate-400 text-center py-8">Aún no tienes premios ganados.</p>
              ) : (
                participations
                  .filter(p => parseFloat(p.prize_amount) > 0)
                  .map(p => {
                    const isPaid = p.prize_status === 'paid'
                    return (
                      <div
                        key={p.id}
                        className={`${isPaid ? 'bg-emerald-500/20 border-emerald-500/30' : 'bg-orange-500/20 border-orange-500/30'} rounded-lg p-4 border`}
                      >
                        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center mb-3 gap-2">
                          <div>
                            <p className="text-white font-semibold text-sm sm:text-base">
                              {p.position === 1 ? '1° Lugar' : '2° Lugar'} - {p.admin_jornadas?.name || 'Jornada'}
                            </p>
                            <p className="text-slate-400 text-xs sm:text-sm">Folio: {p.folio}</p>
                          </div>
                          <span className={`${isPaid ? 'bg-emerald-500' : 'bg-orange-500'} text-white px-3 py-1 rounded-full text-xs sm:text-sm self-start sm:self-auto`}>
                            {isPaid ? 'Pagado' : 'Pendiente'}
                          </span>
                        </div>
                        <p className={`text-xl sm:text-2xl font-bold ${isPaid ? 'text-emerald-400' : 'text-orange-400'}`}>
                          {formatPrize(parseFloat(p.prize_amount))}
                        </p>
                      </div>
                    )
                  })
              )}
            </div>
          </div>
        )}

        {activeSection === 'ranking' && (
          <div className="bg-white/10 backdrop-blur-lg rounded-xl p-4 sm:p-6 border border-white/20">
            <h3 className="text-lg sm:text-xl font-semibold text-white mb-4">📊 Mi Ranking</h3>
            <p className="text-slate-400 mb-6">Tu posición en el ranking general de La Cascarita.</p>

            {rankingLoading ? (
              <TableSkeleton rows={5} />
            ) : rankingError ? (
              <ErrorState message="No se pudo cargar el ranking." onRetry={fetchRanking} />
            ) : (
              <>
                <div className="bg-emerald-500/20 rounded-lg p-4 sm:p-6 border border-emerald-500/30 mb-6">
                  <p className="text-slate-400 mb-2">Tu posición actual</p>
                  <p className="text-3xl sm:text-4xl font-bold text-emerald-400 mb-2">#{myRanking?.pos || '-'}</p>
                  <p className="text-slate-300">{user?.username}</p>
                  <p className="text-emerald-300 text-sm mt-1">{myRanking?.points || 0} puntos</p>
                </div>

                <h4 className="text-base sm:text-lg font-semibold text-white mb-4">Ranking General</h4>
                <div className="space-y-3">
                  {ranking.map((item) => {
                    const isYou = item.user_id === user?.id
                    return (
                      <div
                        key={item.user_id}
                        className={`flex items-center justify-between rounded-lg p-3 sm:p-4 border ${
                          isYou
                            ? 'bg-emerald-500/10 border-l-4 border-emerald-500'
                            : 'bg-white/5 border-white/10'
                        }`}
                      >
                        <div className="flex items-center gap-3 sm:gap-4">
                          <span className={`text-lg sm:text-xl font-bold ${
                            item.pos === 1 ? 'text-yellow-400' :
                            item.pos === 2 ? 'text-slate-300' :
                            item.pos === 3 ? 'text-orange-400' :
                            'text-slate-400'
                          }`}>
                            {item.pos}
                          </span>
                          <span className="text-white font-semibold text-sm sm:text-base">{item.username}</span>
                          {isYou && <span className="bg-emerald-500 text-white px-2 py-1 rounded text-xs">Tú</span>}
                        </div>
                        <span className="text-slate-400 text-xs sm:text-sm">{item.points} pts</span>
                      </div>
                    )
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {activeSection === 'stats' && (
          <div className="bg-white/10 backdrop-blur-lg rounded-xl p-4 sm:p-6 border border-white/20">
            <h3 className="text-lg sm:text-xl font-semibold text-white mb-4">📈 Mis Estadísticas</h3>
            <p className="text-slate-400 mb-6">Análisis detallado de tu rendimiento en las quinielas.</p>

            {statsLoading ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                {Array.from({ length: 4 }).map((_, i) => <CardSkeleton key={i} />)}
              </div>
            ) : statsError ? (
              <ErrorState message="No se pudieron cargar las estadísticas." onRetry={fetchStats} />
            ) : !stats ? (
              <div className="text-center text-slate-400 py-8">No hay estadísticas disponibles.</div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                  <StatCard
                    title="Mis Participaciones"
                    value={stats.totalParticipations}
                    subtitle="Quinielas jugadas"
                    icon="🎯"
                  />
                  <StatCard
                    title="Precisión Global"
                    value={`${stats.globalAccuracy}%`}
                    subtitle="Aciertos promedio"
                    icon="🎯"
                  />
                  <StatCard
                    title="Mejor Racha"
                    value={stats.bestStreak}
                    subtitle="Aciertos consecutivos"
                    icon="🔥"
                  />
                  <StatCard
                    title="Quinielas Ganadas"
                    value={stats.quinielasWon}
                    subtitle="Primeros lugares"
                    icon="🏆"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6">
                  <div className="bg-white/5 rounded-lg p-4 border border-white/10">
                    <h4 className="text-white font-semibold mb-3 text-sm sm:text-base">Distribución de Pronósticos</h4>
                    <div className="space-y-3">
                      {[
                        { label: 'Local', key: 'home', barClass: 'bg-emerald-500' },
                        { label: 'Empate', key: 'draw', barClass: 'bg-blue-500' },
                        { label: 'Visitante', key: 'away', barClass: 'bg-purple-500' }
                      ].map((d) => (
                        <div key={d.key} className="flex items-center justify-between">
                          <span className="text-slate-400 text-xs sm:text-sm">{d.label}</span>
                          <div className="flex items-center gap-2">
                            <div className="w-24 sm:w-32 bg-white/10 rounded-full h-2">
                              <div className={`${d.barClass} h-2 rounded-full`} style={{ width: `${stats.distribution[d.key]}%` }}></div>
                            </div>
                            <span className="text-white text-xs sm:text-sm">{stats.distribution[d.key]}%</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="bg-white/5 rounded-lg p-4 border border-white/10">
                    <h4 className="text-white font-semibold mb-3 text-sm sm:text-base">Rendimiento por Tipo</h4>
                    <div className="space-y-3">
                      {[
                        { label: 'Media Semana', key: 'media_semana', textClass: 'text-emerald-400' },
                        { label: 'Fin de Semana', key: 'fin_de_semana', textClass: 'text-blue-400' },
                        { label: 'Dominical', key: 'dominical', textClass: 'text-purple-400' }
                      ].map((t) => (
                        <div key={t.key} className="flex items-center justify-between">
                          <span className="text-slate-400 text-xs sm:text-sm">{t.label}</span>
                          <span className={`${t.textClass} font-semibold text-xs sm:text-sm`}>{stats.performanceByType[t.key]}%</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {activeSection === 'quinielas' && (
          <div className="bg-white/10 backdrop-blur-lg rounded-xl p-4 sm:p-6 border border-white/20">
            <h3 className="text-lg sm:text-xl font-semibold text-white mb-4">⚽ Quinielas Activas</h3>
            <p className="text-slate-400 mb-6">Selecciona una quiniela para participar.</p>
            
            {bagsLoading ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
                <CardSkeleton />
                <CardSkeleton />
                <CardSkeleton />
              </div>
            ) : bagsError ? (
              <ErrorState message="No se pudieron cargar las quinielas." onRetry={fetchBagPrizes} />
            ) : bagPrizes.length === 0 ? (
              <p className="text-slate-400 text-center py-6">No hay quinielas activas por el momento.</p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
                {bagPrizes.map((bag) => {
                  const styles = {
                    media_semana: {
                      route: '/media-semana',
                      card: 'bg-slate-800/60 border-slate-700',
                      text: 'text-emerald-400',
                      button: 'bg-emerald-500 hover:bg-emerald-600'
                    },
                    fin_de_semana: {
                      route: '/fin-de-semana',
                      card: 'bg-slate-800/60 border-slate-700',
                      text: 'text-emerald-400',
                      button: 'bg-blue-500 hover:bg-blue-600'
                    },
                    dominical: {
                      route: '/dominical',
                      card: 'bg-slate-800/60 border-slate-700',
                      text: 'text-emerald-400',
                      button: 'bg-purple-500 hover:bg-purple-600'
                    }
                  }
                  const style = styles[bag.type] || styles.media_semana
                  const pending = !bag.jornada_id
                  const content = (
                    <>
                      <h4 className="text-base sm:text-lg font-semibold text-white mb-2">
                        {bag.label}
                        {bag.jornada_status === 'inactive' && (
                          <span className="ml-2 text-red-400 text-xs font-semibold">🔒 Cerrada</span>
                        )}
                      </h4>
                      <p className="text-slate-400 text-xs sm:text-sm mb-4">
                        {pending ? 'Partidos por definir' : `${bag.matches_count} partido${bag.matches_count !== 1 ? 's' : ''}`}
                      </p>
                      <div className="space-y-2 mb-4">
                        <div className="flex justify-between text-xs sm:text-sm">
                          <span className="text-slate-400">Premio 1er lugar:</span>
                          <span className={`${style.text} font-semibold`}>{formatCurrency(bag.first_place_prize)}</span>
                        </div>
                        <div className="flex justify-between text-xs sm:text-sm">
                          <span className="text-slate-400">Participantes:</span>
                          <span className="text-white">{bag.participants_count}</span>
                        </div>
                      </div>
                      <div className={`${pending ? 'bg-slate-600' : style.button} text-white font-semibold py-2 rounded-lg text-center text-sm sm:text-base`}>
                        {pending ? 'Próximamente' : 'Participar'}
                      </div>
                    </>
                  )
                  return pending ? (
                    <div key={bag.type} className={`${style.card} rounded-xl p-4 sm:p-6 border opacity-60`}>
                      {content}
                    </div>
                  ) : (
                    <Link
                      key={bag.type}
                      to={style.route}
                      className={`${style.card} rounded-xl p-4 sm:p-6 border hover:scale-105 transition-all block`}
                    >
                      {content}
                    </Link>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {activeSection === 'wallet' && (
          <WalletSection
            balance={balance}
            transactions={transactions}
            participations={participations}
            walletLoading={walletLoading}
            walletError={walletError}
            onDeposit={handleDeposit}
            onWithdraw={handleWithdraw}
            onRefresh={refreshBalance}
          />
        )}

        {activeSection === 'history' && (
          <WalletSection
            defaultTab="participations"
            balance={balance}
            transactions={transactions}
            participations={participations}
            walletLoading={walletLoading}
            walletError={walletError}
            onDeposit={handleDeposit}
            onWithdraw={handleWithdraw}
            onRefresh={refreshBalance}
          />
        )}
      </div>

      {/* Modal datos SPEI */}
      {speiInfo && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center p-4 z-50" onClick={() => setSpeiInfo(null)}>
          <div
            className="bg-slate-800 border border-slate-700 rounded-xl p-5 sm:p-6 max-w-md w-full"
            onClick={(e) => e.stopPropagation()}
          >
            {speiCredited ? (
              <div className="text-center py-4">
                <div className="text-5xl mb-3">✅</div>
                <h3 className="text-xl font-bold text-emerald-400 mb-2">Pago recibido</h3>
                <p className="text-slate-300 text-sm mb-6">
                  Tu recarga de {formatCurrency(speiInfo.amount)} ya fue acreditada a tu saldo.
                </p>
                <button
                  onClick={() => setSpeiInfo(null)}
                  className="w-full bg-emerald-500 hover:bg-emerald-600 text-white font-semibold py-2 rounded-lg transition-all"
                >
                  Cerrar
                </button>
              </div>
            ) : (
              <>
                <h3 className="text-lg font-bold text-white mb-1">Datos para tu transferencia</h3>
                <p className="text-slate-400 text-xs mb-4">Copia estos datos en tu app bancaria para hacer la transferencia SPEI.</p>

                <div className="space-y-3 mb-4">
                  {[
                    { label: 'CLABE', value: speiInfo.clabe, field: 'clabe', mono: true },
                    { label: 'Referencia (campo "Referencia" del SPEI)', value: speiInfo.reference, field: 'reference', mono: true },
                    { label: 'Monto exacto', value: `$${parseFloat(speiInfo.amount).toFixed(2)} MXN`, field: 'amount', mono: false, green: true },
                    ...(speiInfo.manual && user?.username
                      ? [{ label: 'Concepto / Motivo (tu usuario)', value: user.username, field: 'concept', mono: true }]
                      : []),
                  ].map((row) => (
                    <div key={row.field} className="bg-slate-900/60 border border-slate-700 rounded-lg p-3 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-slate-500 text-xs mb-0.5">{row.label}</p>
                        <p className={`${row.mono ? 'font-mono' : 'font-semibold'} ${row.green ? 'text-emerald-400' : 'text-white'} text-sm sm:text-base break-all`}>
                          {row.value}
                        </p>
                      </div>
                      <button
                        onClick={() => copyToClipboard(row.value, row.field)}
                        className={`flex-shrink-0 text-xs font-semibold px-3 py-1.5 rounded-lg transition-all ${
                          copiedField === row.field
                            ? 'bg-emerald-500 text-white'
                            : 'bg-white/10 hover:bg-white/20 text-slate-300'
                        }`}
                      >
                        {copiedField === row.field ? 'Copiado' : 'Copiar'}
                      </button>
                    </div>
                  ))}

                  <div className="bg-slate-900/60 border border-slate-700 rounded-lg p-3">
                    <p className="text-slate-500 text-xs mb-0.5">Banco / Beneficiario</p>
                    <p className="text-white text-sm">{speiInfo.bank_name} · {speiInfo.beneficiary}</p>
                  </div>
                </div>

                <div className="bg-yellow-500/10 border border-yellow-500/30 rounded-lg p-3 mb-4">
                  <p className="text-yellow-400 text-xs">
                    ⚠️ En tu app bancaria coloca la <span className="font-semibold">referencia</span> en el campo "Referencia" (o "Concepto/Motivo" si tu banco no tiene ese campo) y transfiere exactamente <span className="font-semibold">${parseFloat(speiInfo.amount).toFixed(2)} MXN</span>{speiInfo.manual ? ' — en el concepto escribe tu nombre de usuario para identificar tu pago más rápido. Si la referencia llega diferente o vacía, la acreditación puede tardar porque la identificamos por el monto' : ', o el pago no se acreditará automáticamente'}.
                  </p>
                </div>

                <div className="flex items-center gap-3">
                  <p className="text-slate-500 text-xs flex-1">Te avisaremos aquí cuando el pago se acredite.</p>
                  {speiInfo.manual && (
                    <button
                      onClick={handleSpeiNotify}
                      disabled={speiNotified}
                      className={`font-semibold px-4 py-2 rounded-lg transition-all text-sm ${
                        speiNotified
                          ? 'bg-emerald-500/20 text-emerald-400 cursor-default'
                          : 'bg-emerald-500 hover:bg-emerald-600 text-white'
                      }`}
                    >
                      {speiNotified ? '✓ Aviso enviado' : 'Ya transferí'}
                    </button>
                  )}
                  <button
                    onClick={() => setSpeiInfo(null)}
                    className="bg-white/10 hover:bg-white/20 text-slate-300 font-semibold px-4 py-2 rounded-lg transition-all text-sm"
                  >
                    Cerrar
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      <Footer />
    </div>
  )
}

export default Dashboard