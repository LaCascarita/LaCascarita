const Bar = ({ className }) => (
  <div className={`bg-white/10 rounded ${className}`} />
)

const MatchCardSkeleton = () => (
  <div className="bg-white/5 rounded-lg p-4 border border-white/10">
    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
      <div className="flex items-center gap-3 sm:gap-4">
        <Bar className="w-8 h-8 rounded-full shrink-0" />
        <div className="flex items-center gap-2">
          <Bar className="w-8 h-8 sm:w-10 sm:h-10 rounded-full" />
          <div className="space-y-2">
            <Bar className="h-4 w-40 sm:w-56" />
            <Bar className="h-3 w-28 sm:w-40" />
          </div>
          <Bar className="w-8 h-8 sm:w-10 sm:h-10 rounded-full" />
        </div>
      </div>
      <div className="flex gap-2 w-full sm:w-auto">
        <Bar className="h-9 flex-1 sm:w-20" />
        <Bar className="h-9 flex-1 sm:w-20" />
        <Bar className="h-9 flex-1 sm:w-20" />
      </div>
    </div>
  </div>
)

export const MatchListSkeleton = ({ count = 9 }) => (
  <div className="space-y-3">
    {Array.from({ length: count }).map((_, i) => <MatchCardSkeleton key={i} />)}
  </div>
)

export const PageSkeleton = () => (
  <div className="min-h-screen bg-[#0B0B0B] p-4 sm:p-6">
    <div className="max-w-5xl mx-auto animate-pulse space-y-6">
      <div className="flex items-center gap-3">
        <Bar className="w-12 h-12 rounded-full" />
        <Bar className="h-6 w-48" />
      </div>
      <Bar className="h-24 w-full rounded-xl" />
      <div className="bg-white/10 rounded-xl p-4 sm:p-6 space-y-3">
        <Bar className="h-5 w-32" />
        {Array.from({ length: 6 }).map((_, i) => <MatchCardSkeleton key={i} />)}
      </div>
    </div>
  </div>
)

export const TableSkeleton = ({ rows = 5 }) => (
  <div className="space-y-3 animate-pulse">
    {Array.from({ length: rows }).map((_, i) => (
      <div key={i} className="flex items-center justify-between gap-3 py-2">
        <div className="flex items-center gap-3">
          <Bar className="w-6 h-6 rounded" />
          <Bar className="h-4 w-32" />
        </div>
        <Bar className="h-4 w-16" />
      </div>
    ))}
  </div>
)

export const ErrorState = ({ message = 'No se pudieron cargar los datos.', onRetry }) => (
  <div className="text-center py-8 space-y-3">
    <p className="text-red-400">⚠️ {message}</p>
    {onRetry && (
      <button
        onClick={onRetry}
        className="bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold px-4 py-2 rounded-lg transition"
      >
        Reintentar
      </button>
    )}
  </div>
)

export const CardSkeleton = () => (
  <div className="bg-white/5 border border-white/10 rounded-xl p-5 animate-pulse space-y-3">
    <Bar className="h-4 w-24" />
    <Bar className="h-8 w-32" />
    <Bar className="h-3 w-20" />
  </div>
)
