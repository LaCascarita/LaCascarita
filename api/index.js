import { createClient } from '@supabase/supabase-js'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import crypto from 'crypto'
import express from 'express'
import { bbvaConfigured, createSpeiTransfer, getSpeiStatus, bbvaErrorMessage } from './_lib/bbva.js'

const app = express()
app.use(express.json())

let supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim()
let supabaseKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim()

if (supabaseUrl.endsWith('/')) {
  supabaseUrl = supabaseUrl.slice(0, -1)
}

const supabase = createClient(supabaseUrl, supabaseKey)

const JWT_SECRET = process.env.JWT_SECRET || process.env.VITE_JWT_SECRET || 'default_secret_change_in_production'

const resendApiKey = process.env.RESEND_API_KEY
const emailFrom = process.env.EMAIL_FROM || 'La Cascarita <noreply@quinielacascarita.com.mx>'

const maskEmail = (email) => {
  const [local, domain] = email.split('@')
  if (!domain) return email
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2)
  return `${visible}***@${domain}`
}

const sendResetEmail = async (to, code) => {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${resendApiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: emailFrom,
      to: [to],
      subject: 'Código de recuperación - La Cascarita',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #0B0B0B; color: #e2e8f0; padding: 32px; border-radius: 12px;">
          <h2 style="color: #34d399; margin: 0 0 16px;">LA CASCARITA</h2>
          <p>Recibimos una solicitud para restablecer tu contraseña. Usa este código:</p>
          <div style="font-size: 36px; font-weight: bold; letter-spacing: 8px; text-align: center; background: #1e293b; padding: 20px; border-radius: 8px; margin: 24px 0; color: #ffffff;">${code}</div>
          <p style="color: #94a3b8; font-size: 13px;">El código expira en 10 minutos. Si no solicitaste este cambio, ignora este correo.</p>
        </div>
      `
    })
  })

  if (!response.ok) {
    const err = await response.json().catch(() => ({}))
    throw new Error(err.message || `Resend HTTP ${response.status}`)
  }
}

const adminNotifyEmails = (process.env.ADMIN_NOTIFY_EMAIL || '')
  .split(',')
  .map(e => e.trim())
  .filter(Boolean)

const sendAdminNotification = async (subject, lines) => {
  if (!resendApiKey || adminNotifyEmails.length === 0) return
  try {
    const rows = lines.map(([label, value]) =>
      `<tr><td style="padding: 6px 12px; color: #94a3b8; font-size: 13px;">${label}</td><td style="padding: 6px 12px; color: #ffffff; font-weight: bold;">${value}</td></tr>`
    ).join('')
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: emailFrom,
        to: adminNotifyEmails,
        subject: `La Cascarita - ${subject}`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #0B0B0B; color: #e2e8f0; padding: 32px; border-radius: 12px;">
            <h2 style="color: #34d399; margin: 0 0 16px;">LA CASCARITA</h2>
            <p style="margin-bottom: 16px;">${subject}</p>
            <table style="border-collapse: collapse; background: #1e293b; border-radius: 8px; width: 100%;">${rows}</table>
            <p style="color: #94a3b8; font-size: 12px; margin-top: 16px;">Revisa el panel de administración para confirmar.</p>
          </div>
        `
      })
    })
    if (!response.ok) {
      console.error('Admin notification failed:', response.status)
    }
  } catch (e) {
    console.error('Admin notification error:', e.message)
  }
}

// ============================================================
// WEB PUSH (notificaciones PWA)
// ============================================================
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || ''
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || ''
const pushEnabled = !!(VAPID_PUBLIC && VAPID_PRIVATE)

// Carga lazy con import(): el bundler de Vercel lo traza y empaqueta la
// dependencia; un require() dinamico quedaria fuera del bundle.
let webpushPromise = null
const getWebpush = async () => {
  if (!pushEnabled) return null
  if (!webpushPromise) {
    webpushPromise = import('web-push')
      .then(mod => {
        const wp = mod.default || mod
        wp.setVapidDetails(
          process.env.VAPID_SUBJECT || 'mailto:noreply@quinielacascarita.com.mx',
          VAPID_PUBLIC,
          VAPID_PRIVATE
        )
        return wp
      })
      .catch(e => {
        console.error('[push] web-push no disponible:', e.message)
        return null
      })
  }
  return webpushPromise
}

const sendPushToSub = async (sub, payload) => {
  try {
    const wp = await getWebpush()
    if (!wp) return
    await wp.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload),
      { TTL: 86400, urgency: 'high' }
    )
    console.log('[push] enviado OK ->', sub.endpoint.slice(0, 50))
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) {
      await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint)
      console.log('[push] suscripcion expirada eliminada ->', sub.endpoint.slice(0, 50))
    } else {
      console.error('[push] send error:', e.statusCode, e.message, '->', sub.endpoint.slice(0, 50))
    }
  }
}

const sendPushToUsers = async (userIds, payload) => {
  if (!pushEnabled || !userIds || userIds.length === 0) return
  try {
    const { data: subs } = await supabase
      .from('push_subscriptions')
      .select('endpoint, p256dh, auth')
      .in('user_id', [...new Set(userIds)])
    for (const sub of subs || []) await sendPushToSub(sub, payload)
  } catch (e) {
    console.error('[push] toUsers error:', e.message)
  }
}

const sendPushToAll = async (payload) => {
  if (!pushEnabled) return
  try {
    const { data: subs } = await supabase
      .from('push_subscriptions')
      .select('endpoint, p256dh, auth')
    for (const sub of subs || []) await sendPushToSub(sub, payload)
  } catch (e) {
    console.error('[push] toAll error:', e.message)
  }
}

const notifyJornadaParticipants = async (jornada, payload) => {
  try {
    const { data: parts } = await supabase
      .from('participations')
      .select('user_id')
      .eq('jornada_id', jornada.id)
      .eq('participation_status', 'confirmed')
    await sendPushToUsers((parts || []).map(p => p.user_id), payload)
  } catch (e) {
    console.error('[push] notifyParticipants error:', e.message)
  }
}

// ============================================================
// RATE LIMITING (ventana fija en memoria; suficiente para beta)
// ============================================================
const rateBuckets = new Map()
const clientIp = (req) =>
  (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown'

const rateLimit = ({ windowMs, max, keyFn }) => (req, res, next) => {
  if (rateBuckets.size > 10000) rateBuckets.clear()
  const key = `${req.path}:${keyFn ? keyFn(req) : clientIp(req)}`
  const now = Date.now()
  let bucket = rateBuckets.get(key)
  if (!bucket || now - bucket.start > windowMs) {
    bucket = { start: now, count: 0 }
    rateBuckets.set(key, bucket)
  }
  bucket.count++
  if (bucket.count > max) {
    res.setHeader('Retry-After', Math.ceil((bucket.start + windowMs - now) / 1000))
    return res.status(429).json({ error: 'Demasiados intentos. Intenta más tarde.' })
  }
  next()
}

// Vercel rewrites /api/login -> /api/index?path=login
app.use((req, res, next) => {
  if (req.query.path) {
    req.url = `/api/${req.query.path}`
  }
  next()
})

// Auth
app.post('/api/login', rateLimit({ windowMs: 5 * 60 * 1000, max: 20 }), async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const { username, password } = req.body
    if (!username || !password) {
      return res.status(400).json({ error: 'Usuario y contraseña son requeridos' })
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('*')
      .eq('username', username)
      .single()

    if (userError || !user) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos' })
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash)
    if (!passwordMatch) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos' })
    }

    const userData = {
      id: user.id,
      username: user.username,
      user_id: user.user_id,
      phone: user.phone,
      balance: user.balance,
      role: user.role
    }

    const accessToken = jwt.sign(userData, JWT_SECRET, { expiresIn: '15m' })
    const refreshToken = jwt.sign(userData, JWT_SECRET, { expiresIn: '7d' })

    res.setHeader('Set-Cookie', [
      `access_token=${accessToken}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${15 * 60}`,
      `refresh_token=${refreshToken}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${7 * 24 * 60 * 60}`
    ])

    res.json({ message: 'Login exitoso', user: userData })
  } catch (error) {
    res.status(500).json({ error: 'Error interno del servidor' })
  }
})

app.post('/api/register', rateLimit({ windowMs: 10 * 60 * 1000, max: 10 }), async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    if (!supabaseUrl || !supabaseKey) {
      return res.status(500).json({ error: 'Variables de entorno de Supabase no configuradas' })
    }

    const { username, phone, email, password, birth_date } = req.body
    if (!username || !email || !password || !birth_date) {
      return res.status(400).json({ error: 'Usuario, correo, fecha de nacimiento y contraseña son requeridos' })
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres' })
    }

    const birth = new Date(`${birth_date}T00:00:00`)
    const turns18 = new Date(birth.getFullYear() + 18, birth.getMonth(), birth.getDate())
    if (isNaN(birth.getTime()) || birth > new Date()) {
      return res.status(400).json({ error: 'La fecha de nacimiento no es válida' })
    }
    if (turns18 > new Date()) {
      return res.status(400).json({ error: 'Debes ser mayor de 18 años para registrarte' })
    }

    const normalizedPhone = (phone || '').trim()
    if (normalizedPhone && !/^\d{10}$/.test(normalizedPhone)) {
      return res.status(400).json({ error: 'El teléfono debe tener 10 dígitos' })
    }

    const normalizedEmail = email.trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ error: 'Ingresa un correo válido' })
    }

    const { data: existingUsername } = await supabase
      .from('users')
      .select('username')
      .eq('username', username)
      .limit(1)

    if (existingUsername && existingUsername.length > 0) {
      return res.status(400).json({ error: 'El nombre de usuario ya está registrado' })
    }

    if (normalizedPhone) {
      const { data: existingPhone } = await supabase
        .from('users')
        .select('phone')
        .eq('phone', normalizedPhone)
        .eq('role', 'user')
        .limit(1)

      if (existingPhone && existingPhone.length > 0) {
        return res.status(400).json({ error: 'El teléfono ya está registrado para un usuario' })
      }
    }

    const { data: existingEmail } = await supabase
      .from('users')
      .select('email')
      .eq('email', normalizedEmail)
      .eq('role', 'user')
      .limit(1)

    if (existingEmail && existingEmail.length > 0) {
      return res.status(400).json({ error: 'El correo ya está registrado para un usuario' })
    }

    const randomNumber = Math.floor(Math.random() * 900000) + 100000
    const userId = `LC-${randomNumber}`
    const passwordHash = await bcrypt.hash(password, 10)

    const { data: newUser, error: insertError } = await supabase
      .from('users')
      .insert([{ username, phone: normalizedPhone || null, email: normalizedEmail, birth_date, user_id: userId, password_hash: passwordHash, balance: 0.00 }])
      .select()
      .single()

    if (insertError) {
      return res.status(500).json({ error: 'Error al registrar usuario: ' + insertError.message })
    }

    const userData = {
      id: newUser.id,
      username: newUser.username,
      user_id: newUser.user_id,
      phone: newUser.phone,
      balance: newUser.balance
    }

    const accessToken = jwt.sign(userData, JWT_SECRET, { expiresIn: '15m' })
    const refreshToken = jwt.sign(userData, JWT_SECRET, { expiresIn: '7d' })

    res.setHeader('Set-Cookie', [
      `access_token=${accessToken}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${15 * 60}`,
      `refresh_token=${refreshToken}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${7 * 24 * 60 * 60}`
    ])

    res.status(201).json({ message: 'Usuario registrado exitosamente', user: userData })
  } catch (error) {
    res.status(500).json({ error: 'Error interno del servidor: ' + error.message })
  }
})

app.get('/api/me', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const cookies = req.headers.cookie || ''
    const access_token = cookies.split('; ').find(cookie => cookie.startsWith('access_token='))?.split('=')[1]

    if (!access_token) {
      return res.status(401).json({ error: 'No autorizado' })
    }

    const decoded = jwt.verify(access_token, JWT_SECRET)

    const { data: userData, error: userError } = await supabase
      .from('users')
      .select('id, username, user_id, phone, balance, role')
      .eq('id', decoded.id)
      .single()

    if (userError || !userData) {
      return res.status(404).json({ error: 'Usuario no encontrado' })
    }

    res.json({ user: userData })
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expirado' })
    }
    if (error.name === 'JsonWebTokenError') {
      return res.status(403).json({ error: 'Token inválido' })
    }
    res.status(500).json({ error: 'Error interno del servidor' })
  }
})

app.post('/api/logout', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  res.setHeader('Set-Cookie', [
    'access_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0',
    'refresh_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'
  ])

  res.json({ message: 'Logout exitoso' })
})

app.post('/api/refresh', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const cookies = req.headers.cookie || ''
    const refresh_token = cookies.split('; ').find(cookie => cookie.startsWith('refresh_token='))?.split('=')[1]

    if (!refresh_token) {
      return res.status(401).json({ error: 'No autorizado' })
    }

    const decoded = jwt.verify(refresh_token, JWT_SECRET)

    const { data: userData, error: userError } = await supabase
      .from('users')
      .select('id, username, user_id, phone, balance, role')
      .eq('id', decoded.id)
      .single()

    if (userError || !userData) {
      return res.status(404).json({ error: 'Usuario no encontrado' })
    }

    const payload = {
      id: userData.id,
      username: userData.username,
      user_id: userData.user_id,
      phone: userData.phone,
      balance: userData.balance,
      role: userData.role
    }

    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: '1h' })

    res.setHeader('Set-Cookie', [
      `access_token=${accessToken}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${60 * 60}`
    ])

    res.json({ user: payload })
  } catch (error) {
    if (error.name === 'TokenExpiredError' || error.name === 'JsonWebTokenError') {
      return res.status(401).json({ error: 'Sesión inválida' })
    }
    res.status(500).json({ error: 'Error interno del servidor' })
  }
})

app.post('/api/send-verification', rateLimit({ windowMs: 10 * 60 * 1000, max: 5, keyFn: (req) => `u:${req.body?.username || ''}` }), async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const { username } = req.body
    if (!username) {
      return res.status(400).json({ error: 'El nombre de usuario es requerido' })
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, email, username')
      .eq('username', username)
      .eq('role', 'user')
      .single()

    if (userError || !user) {
      return res.status(404).json({ error: 'Usuario no encontrado' })
    }

    if (!user.email) {
      return res.status(400).json({ error: 'Esta cuenta no tiene un correo registrado. Contacta a soporte por WhatsApp.' })
    }

    if (!resendApiKey) {
      return res.status(500).json({ error: 'Error de configuración del servidor' })
    }

    const code = String(crypto.randomInt(100000, 1000000))
    const codeHash = crypto.createHash('sha256').update(code).digest('hex')
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()

    await supabase
      .from('password_reset_codes')
      .update({ used: true })
      .eq('user_id', user.id)
      .eq('used', false)

    const { error: insertError } = await supabase
      .from('password_reset_codes')
      .insert([{ user_id: user.id, code_hash: codeHash, expires_at: expiresAt }])

    if (insertError) {
      return res.status(500).json({ error: 'Error al generar código' })
    }

    await sendResetEmail(user.email, code)

    res.json({ message: 'Código enviado exitosamente', maskedEmail: maskEmail(user.email), username: user.username })
  } catch (error) {
    res.status(500).json({ error: 'Error al enviar código de verificación: ' + error.message })
  }
})

app.post('/api/verify-code', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const { username, code, newPassword } = req.body
    if (!username || !code || !newPassword) {
      return res.status(400).json({ error: 'Todos los campos son requeridos' })
    }

    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres' })
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, username')
      .eq('username', username)
      .eq('role', 'user')
      .single()

    if (userError || !user) {
      return res.status(404).json({ error: 'Usuario no encontrado' })
    }

    const { data: resetCode } = await supabase
      .from('password_reset_codes')
      .select('id, code_hash, expires_at, attempts')
      .eq('user_id', user.id)
      .eq('used', false)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (!resetCode || resetCode.attempts >= 5) {
      return res.status(400).json({ error: 'Código inválido o expirado. Solicita uno nuevo.' })
    }

    const codeHash = crypto.createHash('sha256').update(code).digest('hex')
    if (codeHash !== resetCode.code_hash) {
      await supabase
        .from('password_reset_codes')
        .update({ attempts: resetCode.attempts + 1 })
        .eq('id', resetCode.id)
      return res.status(400).json({ error: 'Código inválido o expirado' })
    }

    const passwordHash = await bcrypt.hash(newPassword, 10)
    const { error: updateError } = await supabase
      .from('users')
      .update({ password_hash: passwordHash })
      .eq('username', username)

    if (updateError) {
      return res.status(500).json({ error: 'Error al actualizar contraseña' })
    }

    await supabase
      .from('password_reset_codes')
      .update({ used: true })
      .eq('id', resetCode.id)

    res.json({ message: 'Contraseña actualizada exitosamente' })
  } catch (error) {
    res.status(500).json({ error: 'Error al verificar código: ' + error.message })
  }
})

app.post('/api/admin-login', rateLimit({ windowMs: 5 * 60 * 1000, max: 10 }), async (req, res) => {
  res.setHeader('Access-Control-Allow-Credentials', true)
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const { username, password } = req.body
    if (!username || !password) {
      return res.status(400).json({ error: 'Usuario y contraseña requeridos' })
    }

    const { data: user, error } = await supabase
      .from('users')
      .select('*')
      .eq('username', username)
      .eq('role', 'admin')
      .single()

    if (error || !user) {
      return res.status(401).json({ error: 'Credenciales inválidas' })
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash)
    if (!passwordMatch) {
      return res.status(401).json({ error: 'Credenciales inválidas' })
    }

    const token = jwt.sign(
      { userId: user.id, username: user.username, role: 'admin' },
      process.env.JWT_SECRET || 'your-secret-key',
      { expiresIn: '24h' }
    )

    const isProduction = process.env.NODE_ENV === 'production'
    const secureFlag = isProduction ? '; Secure' : ''
    const sameSite = isProduction ? 'None' : 'Lax'
    res.setHeader('Set-Cookie', `admin_token=${token}; HttpOnly; Path=/; Max-Age=86400; SameSite=${sameSite}${secureFlag}`)

    res.status(200).json({
      success: true,
      user: { id: user.id, username: user.username, role: user.role }
    })
  } catch (error) {
    res.status(500).json({ error: 'Error interno del servidor' })
  }
})

// Ligas habilitadas para las quinielas (IDs de APIfootball)
const ALLOWED_LEAGUES = [
  153, 164, // Championship, Ligue 2 (actuales)
  // Ligas locales y de América
  235, 236, 332, 44, 99,
  // Ligas de Europa
  152, 302, 207, 175, 168,
  // Torneos internacionales de clubes
  3, 4, 5, 431, 18, 385,
  // Selecciones nacionales
  28, 23, 27, 633, 24, 17, 1, 664
]

// ============================================================
// PROVEEDOR DE FUTBOL: 'apifootball' (actual) | 'apisports' (nuevo)
// Se cambia con la variable FOOTBALL_PROVIDER; las jornadas guardan
// el proveedor con el que se crearon para sincronizar contra el correcto.
// ============================================================
const FOOTBALL_PROVIDER = process.env.FOOTBALL_PROVIDER || 'apifootball'
const APISPORTS_BASE = 'https://v3.football.api-sports.io'

// IDs de ligas equivalentes en API-Sports (api-football.com)
const APISPORTS_LEAGUES = [
  262, 263, 253, 128, // Liga MX, Expansion MX, MLS, Liga Profesional Argentina
  39, 40, 140, 135, 78, 71, 61, 62, 88, 94, // Europa
  2, 3, 848, 13, 11, // Copas internacionales de clubes
  48, 143, 137, // Copas domesticas: League Cup (EFL), Copa del Rey, Coppa Italia
  1, 4, 9, 5, 16, 22, 31, 32, 34 // Selecciones
]

// Nombres de liga que se repiten entre ligas habilitadas (ej. "Serie A" existe
// en Brasil y en Italia): se les agrega el pais para diferenciarlas
const AMBIGUOUS_LEAGUE_NAMES = new Set(['Serie A'])
// Overrides de nombre para ligas cuyo nombre de API no es reconocible
const LEAGUE_DISPLAY_NAMES = {
  'League Cup': 'EFL Cup (Copa de Inglaterra)',
  'Copa del Rey': 'Copa del Rey (Copa de España)',
  'Coppa Italia': 'Coppa Italia (Copa de Italia)'
}
const leagueDisplayName = (name, country) => {
  if (name && LEAGUE_DISPLAY_NAMES[name]) return LEAGUE_DISPLAY_NAMES[name]
  return name && AMBIGUOUS_LEAGUE_NAMES.has(name) && country ? `${name} (${country})` : name
}

const sportsFetch = async (path) => {
  const key = process.env.FOOTBALL_API_SPORTS_KEY
  if (!key) throw new Error('FOOTBALL_API_SPORTS_KEY not configured')
  const r = await fetch(`${APISPORTS_BASE}${path}`, {
    headers: { 'x-apisports-key': key }
  })
  if (!r.ok) throw new Error(`API-Sports request failed: ${r.status}`)
  const data = await r.json()
  return data.response || []
}

// Normaliza un evento de API-Sports al formato interno de la app
const normSportsFixture = (f) => ({
  match_id: f.fixture?.id,
  league_id: f.league?.id,
  league_name: leagueDisplayName(f.league?.name, f.league?.country),
  home_team_name: f.teams?.home?.name,
  away_team_name: f.teams?.away?.name,
  home_team_badge: f.teams?.home?.logo,
  away_team_badge: f.teams?.away?.logo,
  match_date: f.fixture?.date,
  match_status: f.fixture?.status?.short,
  home_score: f.goals?.home,
  away_score: f.goals?.away
})

app.get('/api/admin/leagues', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    if (FOOTBALL_PROVIDER === 'apisports') {
      const data = await sportsFetch('/leagues?current=true')
      const relevantLeagues = (data || [])
        .filter(l => APISPORTS_LEAGUES.includes(l.league?.id))
        .map(l => ({
          league_id: l.league.id,
          league_name: leagueDisplayName(l.league.name, l.country?.name),
          country_name: l.country?.name,
          league_logo: l.league.logo,
          provider: 'apisports'
        }))
      return res.json({ leagues: relevantLeagues })
    }

    const API_FOOTBALL_KEY = process.env.API_FOOTBALL_KEY
    if (!API_FOOTBALL_KEY) {
      return res.status(500).json({ error: 'API_FOOTBALL_KEY not configured' })
    }

    const response = await fetch(`https://apiv3.apifootball.com/?action=get_leagues&APIkey=${API_FOOTBALL_KEY}`)
    if (!response.ok) throw new Error(`API request failed: ${response.statusText}`)

    const data = await response.json()
    const relevantLeagues = data
      .filter(league => ALLOWED_LEAGUES.includes(parseInt(league.league_id)))
      .map(league => ({ ...league, league_name: leagueDisplayName(league.league_name, league.country_name) }))

    res.json({ leagues: relevantLeagues })
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch leagues' })
  }
})

app.get('/api/admin/fixtures', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { league_id, from, to } = req.query
    if (!league_id || !from || !to) return res.status(400).json({ error: 'Missing required parameters: league_id, from, to' })

    if (FOOTBALL_PROVIDER === 'apisports') {
      const season = String(from).split('-')[0]
      const data = await sportsFetch(`/fixtures?league=${league_id}&season=${season}&from=${from}&to=${to}&timezone=America/Mexico_City`)
      const matches = (data || []).map(normSportsFixture)
      return res.json({ matches })
    }

    const API_FOOTBALL_KEY = process.env.API_FOOTBALL_KEY

    if (!API_FOOTBALL_KEY) return res.status(500).json({ error: 'API_FOOTBALL_KEY not configured' })

    const response = await fetch(`https://apiv3.apifootball.com/?action=get_events&from=${from}&to=${to}&league_id=${league_id}&timezone=America/Mexico_City&APIkey=${API_FOOTBALL_KEY}`)
    if (!response.ok) throw new Error(`API request failed: ${response.statusText}`)

    const data = await response.json()
    const matches = data.map(match => ({
      match_id: match.match_id,
      league_id: match.league_id,
      league_name: leagueDisplayName(match.league_name, match.country_name),
      home_team_name: match.match_hometeam_name,
      away_team_name: match.match_awayteam_name,
      home_team_badge: match.team_home_badge,
      away_team_badge: match.team_away_badge,
      match_date: match.match_date && match.match_time
        ? `${match.match_date}T${match.match_time}:00-06:00`
        : match.match_date
    }))

    res.json({ matches })
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch fixtures' })
  }
})

app.post('/api/admin/save-jornada', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { type, name, start_date, end_date, matches } = req.body

    if (!type || !name || !start_date || !end_date) {
      return res.status(400).json({ error: 'Missing required fields' })
    }

    if (!matches || matches.length === 0) {
      return res.status(400).json({ error: 'Debes seleccionar al menos un partido para la jornada' })
    }

    if (matches.length > 9) return res.status(400).json({ error: 'Maximum 9 matches allowed' })
    if (!['media_semana', 'fin_de_semana', 'dominical'].includes(type)) return res.status(400).json({ error: 'Invalid jornada type' })

    // Solo puede haber una jornada activa por tipo
    const { data: prevJornada } = await supabase
      .from('admin_jornadas')
      .select('id')
      .eq('type', type)
      .eq('status', 'active')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (prevJornada) {
      await supabase
        .from('admin_jornadas')
        .update({ status: 'inactive' })
        .eq('id', prevJornada.id)
    }

    const { data: jornada, error: jornadaError } = await supabase
      .from('admin_jornadas')
      .insert({ type, name, start_date, end_date, status: 'active' })
      .select()
      .single()

    if (jornadaError) throw jornadaError

    const partidosToInsert = matches.map((match, index) => ({
      jornada_id: jornada.id,
      match_id: match.match_id,
      league_id: match.league_id,
      league_name: match.league_name,
      home_team_name: match.home_team_name,
      away_team_name: match.away_team_name,
      home_team_badge: match.home_team_badge,
      away_team_badge: match.away_team_badge,
      match_date: match.match_date,
      match_status: match.match_status || 'NS',
      home_score: match.home_score || null,
      away_score: match.away_score || null,
      provider: match.provider || FOOTBALL_PROVIDER,
      position: index + 1
    }))

    const { error: partidosError } = await supabase
      .from('admin_jornada_partidos')
      .insert(partidosToInsert)

    if (partidosError) throw partidosError

    // Al reemplazar una jornada del mismo tipo que ya tenia participaciones:
    // si los partidos son los mismos (mismo match_id) se migran conservando
    // las selecciones; si cambiaron, se reembolsa el pago al saldo del usuario.
    if (prevJornada) {
      try {
        const { data: prevParts } = await supabase
          .from('participations')
          .select('id, user_id, payment_amount')
          .eq('jornada_id', prevJornada.id)
          .eq('participation_status', 'confirmed')

        if (prevParts && prevParts.length > 0) {
          const { data: prevPartidos } = await supabase
            .from('admin_jornada_partidos')
            .select('id, match_id')
            .eq('jornada_id', prevJornada.id)

          const { data: newPartidos } = await supabase
            .from('admin_jornada_partidos')
            .select('id, match_id')
            .eq('jornada_id', jornada.id)

          const sameMatches = (prevPartidos || []).length > 0 &&
            prevPartidos.length === (newPartidos || []).length &&
            prevPartidos.every(pp => newPartidos.some(np => String(np.match_id) === String(pp.match_id)))

          if (sameMatches) {
            const idMap = new Map()
            for (const pp of prevPartidos) {
              const np = newPartidos.find(n => String(n.match_id) === String(pp.match_id))
              idMap.set(pp.id, np.id)
            }

            const partIds = prevParts.map(p => p.id)
            await supabase
              .from('participations')
              .update({ jornada_id: jornada.id })
              .in('id', partIds)

            const { data: preds } = await supabase
              .from('predictions')
              .select('id, match_id')
              .in('participation_id', partIds)

            for (const pred of preds || []) {
              const newPartidoId = idMap.get(pred.match_id)
              if (newPartidoId) {
                await supabase
                  .from('predictions')
                  .update({ match_id: newPartidoId })
                  .eq('id', pred.id)
              }
            }
            console.log(`[save-jornada] Migradas ${partIds.length} participaciones a la nueva jornada ${jornada.id}`)
          } else {
            for (const p of prevParts) {
              await creditUserBalance(
                p.user_id,
                parseFloat(p.payment_amount) || 0,
                p.id,
                'Reembolso por jornada reemplazada con partidos distintos'
              )
              await supabase
                .from('participations')
                .update({ participation_status: 'cancelled', payment_status: 'refunded' })
                .eq('id', p.id)
            }
            console.log(`[save-jornada] Reembolsadas ${prevParts.length} participaciones de la jornada ${prevJornada.id}`)
          }
        }
      } catch (migrationError) {
        console.error('[save-jornada] Error migrando participaciones:', migrationError)
      }
    }

    await sendPushToAll({
      title: '¡Nueva quiniela abierta!',
      body: `${jornada.name} — ya puedes jugar`,
      url: '/dashboard'
    })

    res.json({ success: true, jornada })
  } catch (error) {
    res.status(500).json({ error: 'Failed to save jornada' })
  }
})

app.get('/api/admin/get-jornada', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { type } = req.query
    if (!type) return res.status(400).json({ error: 'Missing type parameter' })

    const { data: jornada, error: jornadaError } = await supabase
      .from('admin_jornadas')
      .select('*')
      .eq('type', type)
      .in('status', ['active', 'inactive'])
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    if (jornadaError && jornadaError.code !== 'PGRST116') throw jornadaError
    if (!jornada) return res.json({ jornada: null, matches: [] })

    const { data: matches, error: matchesError } = await supabase
      .from('admin_jornada_partidos')
      .select('*')
      .eq('jornada_id', jornada.id)
      .order('position')

    if (matchesError) throw matchesError

    res.json({ jornada, matches })
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch jornada' })
  }
})

app.get('/api/football/fixtures', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const { date, bagType, leagueId } = req.query
    if (!date) return res.status(400).json({ error: 'Date parameter is required' })

    const API_KEY = process.env.API_FOOTBALL_KEY
    if (!API_KEY) return res.status(500).json({ error: 'API key not configured' })

    const BASE_URL = 'https://apiv3.apifootball.com/'
    let url = `${BASE_URL}?action=get_events&APIkey=${API_KEY}&from=${date}&to=${date}&match_status=FT&timezone=America/Mexico_City`

    if (leagueId) url += `&league_id=${leagueId}`

    const response = await fetch(url)
    if (!response.ok) {
      const errorText = await response.text()
      return res.status(500).json({ error: `API request failed: ${response.status} ${response.statusText}`, details: errorText })
    }

    const data = await response.json()

    if (bagType) {
      const leagueMappings = {
        'media-semana': ALLOWED_LEAGUES,
        'fin-de-semana': ALLOWED_LEAGUES,
        'dominical': ALLOWED_LEAGUES
      }

      const leagueIds = leagueMappings[bagType]
      if (leagueIds && Array.isArray(data)) {
        const filteredData = data.filter(match => leagueIds.includes(parseInt(match.league_id)))
        return res.json(filteredData)
      }
    }

    res.json(data)
  } catch (error) {
    res.status(500).json({ error: 'Error fetching fixtures', details: error.message })
  }
})

app.get('/api/football/jornada-matches', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const { type } = req.query
    if (!type) return res.status(400).json({ error: 'Missing type parameter' })

    // Devuelve la jornada mas reciente del tipo, sea cual sea su status.
    // El frontend usa jornada.status para mostrarla como cerrada.
    let { data: jornada, error: jornadaError } = await supabase
      .from('admin_jornadas')
      .select('*')
      .eq('type', type)
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    if (jornadaError && jornadaError.code !== 'PGRST116') throw jornadaError
    if (!jornada) return res.json({ jornada: null, matches: [] })

    const { data: matches, error: matchesError } = await supabase
      .from('admin_jornada_partidos')
      .select('*')
      .eq('jornada_id', jornada.id)
      .order('position')

    if (matchesError) throw matchesError

    jornada = await autoCloseJornadaIfNeeded(jornada, matches)

    res.json({ jornada, matches })
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch jornada matches' })
  }
})

app.get('/api/football/upcoming-matches', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const types = ['media_semana', 'fin_de_semana', 'dominical']
    const bagLabels = {
      media_semana: 'Media Semana',
      fin_de_semana: 'Fin de Semana',
      dominical: 'Dominical'
    }
    const result = []

    for (const type of types) {
      const { data: jornada, error: jornadaError } = await supabase
        .from('admin_jornadas')
        .select('id, name, type, status')
        .eq('type', type)
        .order('created_at', { ascending: false })
        .limit(1)
        .single()

      if (jornadaError && jornadaError.code === 'PGRST116') continue
      if (jornadaError) throw jornadaError
      if (!jornada || jornada.status === 'completed') continue

      const { data: matches, error: matchesError } = await supabase
        .from('admin_jornada_partidos')
        .select('id, home_team_name, away_team_name, match_date')
        .eq('jornada_id', jornada.id)
        .order('position', { ascending: true })
        .limit(1)

      if (matchesError) throw matchesError
      if (!matches || matches.length === 0) continue

      const match = matches[0]
      const dateObj = new Date(match.match_date)
      const dateStr = dateObj.toLocaleString('es-MX', {
        timeZone: 'America/Mexico_City',
        weekday: 'long',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      })

      result.push({
        id: match.id,
        home: match.home_team_name,
        away: match.away_team_name,
        date: dateStr.charAt(0).toUpperCase() + dateStr.slice(1),
        type: bagLabels[type] || jornada.name
      })
    }

    res.json(result)
  } catch (error) {
    console.error('Error fetching upcoming matches:', error)
    res.status(500).json({ error: 'Failed to fetch upcoming matches' })
  }
})

// Proxy de escudos de API-Football para el PDF (evita CORS en el navegador)
app.get('/api/badge-proxy', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const { url } = req.query
    let u
    try { u = new URL(url) } catch { return res.status(400).end() }
    if (!u.hostname.endsWith('apifootball.com') && !u.hostname.endsWith('api-sports.io')) return res.status(400).json({ error: 'Host no permitido' })

    const r = await fetch(url)
    if (!r.ok) return res.status(502).end()
    res.setHeader('Content-Type', r.headers.get('content-type') || 'image/png')
    res.setHeader('Cache-Control', 'public, max-age=86400')
    res.send(Buffer.from(await r.arrayBuffer()))
  } catch (e) {
    res.status(500).end()
  }
})

// ============================================================
// HELPERS DE AUTENTICACION Y SALDO
// ============================================================
const getUserFromToken = (req) => {
  try {
    const cookies = req.headers.cookie || ''
    const access_token = cookies.split('; ').find(cookie => cookie.startsWith('access_token='))?.split('=')[1]
    if (!access_token) return null
    return jwt.verify(access_token, JWT_SECRET)
  } catch (error) {
    return null
  }
}

const getAdminFromToken = (req) => {
  const cookies = req.headers.cookie || ''
  const getCookie = (name) =>
    cookies.split('; ').find(cookie => cookie.startsWith(`${name}=`))?.split('=')[1]

  try {
    const admin_token = getCookie('admin_token')
    if (admin_token) return jwt.verify(admin_token, JWT_SECRET)
  } catch (error) {
    // admin_token invalido o expirado, intentar con la sesion normal
  }

  // Fallback: sesion de usuario normal con rol admin (access_token o refresh_token)
  for (const name of ['access_token', 'refresh_token']) {
    try {
      const token = getCookie(name)
      if (!token) continue
      const user = jwt.verify(token, JWT_SECRET)
      if (user?.role === 'admin') return user
    } catch (error) {
      // token expirado o invalido, probar el siguiente
    }
  }
  return null
}

// Dígito verificador CLABE (algoritmo ABM: pesos 3-7-1 sobre los primeros 17 dígitos)
const isValidClabe = (clabe) => {
  if (!/^\d{18}$/.test(clabe || '')) return false
  const weights = [3, 7, 1]
  let sum = 0
  for (let i = 0; i < 17; i++) sum += (Number(clabe[i]) * weights[i % 3]) % 10
  return (10 - (sum % 10)) % 10 === Number(clabe[17])
}

const RFC_CHAR_VALUES = (() => {
  // Tabla oficial del SAT: 0-9 = 0-9, A-N = 10-23, & = 24, O-Z = 25-36, espacio = 37, Ñ = 38
  const map = { '&': 24, ' ': 37, 'Ñ': 38 }
  for (let i = 0; i <= 9; i++) map[String(i)] = i
  for (let i = 0; i < 14; i++) map['ABCDEFGHIJKLMN'[i]] = 10 + i
  for (let i = 0; i < 12; i++) map['OPQRSTUVWXYZ'[i]] = 25 + i
  return map
})()

const isValidRfcCheckDigit = (rfc) => {
  let sum = 0
  for (let i = 0; i < 12; i++) sum += (RFC_CHAR_VALUES[rfc[i]] ?? 0) * (13 - i)
  const remainder = sum % 11
  const expected = remainder === 0 ? '0' : (11 - remainder === 10 ? 'A' : String(11 - remainder))
  return rfc[12] === expected
}

const validateRfc = (rfc) => {
  const normalized = (rfc || '').trim().toUpperCase()
  if (!/^[A-ZÑ&]{4}\d{6}[A-Z0-9]{3}$/.test(normalized)) {
    return { valid: false, error: 'El RFC debe tener 13 caracteres: 4 letras, fecha de nacimiento (AAMMDD) y homoclave' }
  }
  const yy = Number(normalized.slice(4, 6))
  const mm = Number(normalized.slice(6, 8))
  const dd = Number(normalized.slice(8, 10))
  const currentYy = new Date().getFullYear() % 100
  const year = yy <= currentYy ? 2000 + yy : 1900 + yy
  const birth = new Date(year, mm - 1, dd)
  if (mm < 1 || mm > 12 || dd < 1 || birth.getFullYear() !== year || birth.getMonth() !== mm - 1 || birth.getDate() !== dd) {
    return { valid: false, error: 'La fecha de nacimiento del RFC no es válida' }
  }
  const turns18 = new Date(year + 18, mm - 1, dd)
  if (turns18 > new Date()) {
    return { valid: false, error: 'Debes ser mayor de 18 años para registrarte' }
  }
  if (!isValidRfcCheckDigit(normalized)) {
    return { valid: false, error: 'El dígito verificador del RFC no es válido. Revisa que esté bien escrito' }
  }
  return { valid: true, rfc: normalized }
}

const createBalanceTransaction = async ({ user_id, type, amount, balance_before, balance_after, reference_id = null, participation_id = null, description = '' }) => {
  const { error } = await supabase
    .from('user_balance_transactions')
    .insert([{ user_id, type, amount, balance_before, balance_after, reference_id, participation_id, description, status: 'completed' }])
  if (error) throw new Error('Error creating transaction: ' + error.message)
}

const creditUserBalance = async (userId, amount, referenceId, description) => {
  const { data: user, error: userError } = await supabase
    .from('users')
    .select('balance')
    .eq('id', userId)
    .single()

  if (userError || !user) throw new Error('User not found')

  const balanceBefore = parseFloat(user.balance) || 0
  const balanceAfter = balanceBefore + amount

  const { error: updateError } = await supabase
    .from('users')
    .update({ balance: balanceAfter })
    .eq('id', userId)

  if (updateError) throw new Error('Error updating balance: ' + updateError.message)

  await createBalanceTransaction({
    user_id: userId,
    type: 'deposit',
    amount: amount,
    balance_before: balanceBefore,
    balance_after: balanceAfter,
    reference_id: referenceId,
    description
  })

  return balanceAfter
}

// Aplica el resultado de una dispersión SPEI: marca pagado o reembolsa al usuario
const applyPayoutResult = async (externalReference, succeeded) => {
  if (!externalReference) return

  const { data: payoutPayment } = await supabase
    .from('payments')
    .select('*')
    .eq('external_reference', externalReference)
    .eq('direction', 'withdrawal')
    .maybeSingle()

  if (!payoutPayment || payoutPayment.status === 'paid' || payoutPayment.status === 'failed') return

  const newStatus = succeeded ? 'paid' : 'failed'

  await supabase
    .from('payments')
    .update({ status: newStatus, paid_at: succeeded ? new Date().toISOString() : null })
    .eq('id', payoutPayment.id)

  await supabase
    .from('withdrawals')
    .update({ status: succeeded ? 'paid' : 'rejected', processed_at: new Date().toISOString() })
    .eq('payment_id', payoutPayment.id)

  if (!succeeded) {
    await creditUserBalance(payoutPayment.user_id, parseFloat(payoutPayment.amount), payoutPayment.id, 'Reembolso por retiro fallido')
  }
}

// Consulta a BBVA el estado de los retiros en proceso y aplica el resultado
const syncBbvaWithdrawalStatuses = async (payments) => {
  if (!bbvaConfigured()) return
  for (const payment of payments || []) {
    const seqRef = payment.provider_metadata?.bbva_sequence_reference
    if (payment.status !== 'processing' || !seqRef) continue
    try {
      const { ok, data } = await getSpeiStatus(seqRef, payment.provider_metadata?.bbva_operation_year)
      if (!ok) continue
      const statusId = String(data?.status?.id || '')
      if (statusId === '207') {
        await applyPayoutResult(payment.external_reference, true)
      } else if (statusId.startsWith('3')) {
        await applyPayoutResult(payment.external_reference, false)
      }
    } catch (error) {
      console.error('BBVA status sync error:', error.message)
    }
  }
}

const reconcileSpeiPayments = async (userId) => {
  try {
    const merchantId = process.env.OPENPAY_MERCHANT_ID
    const privateKey = process.env.OPENPAY_PRIVATE_KEY
    const baseUrl = (process.env.OPENPAY_BASE_URL || 'https://sandbox-api.openpay.mx/v1').replace(/\/$/, '')
    if (!merchantId || !privateKey) return

    const { data: pending } = await supabase
      .from('payments')
      .select('id, user_id, amount, provider_metadata')
      .eq('user_id', userId)
      .eq('provider', 'spei')
      .eq('status', 'pending')

    const authHeaders = { 'Authorization': `Basic ${Buffer.from(`${privateKey}:`).toString('base64')}` }
    for (const payment of (pending || [])) {
      const txId = payment.provider_metadata?.openpay_transaction_id
      if (!txId) continue
      try {
        const r = await fetch(`${baseUrl}/${merchantId}/charges/${txId}`, { headers: authHeaders })
        if (!r.ok) continue
        const charge = await r.json()
        if (charge.status !== 'completed') continue

        const { data: updated } = await supabase
          .from('payments')
          .update({ status: 'paid', paid_at: new Date().toISOString(), provider_metadata: charge })
          .eq('id', payment.id)
          .eq('status', 'pending')
          .select('id')

        if (!updated || updated.length === 0) continue
        await creditUserBalance(payment.user_id, parseFloat(payment.amount), payment.id, 'Recarga SPEI confirmada')
      } catch (e) {
        // Si un cargo falla, continuar con el siguiente
      }
    }
  } catch (e) {
    console.error('reconcileSpeiPayments error:', e.message)
  }
}

const creditPrizeBalance = async (userId, amount, participationId, description) => {
  const { data: user, error: userError } = await supabase
    .from('users')
    .select('balance')
    .eq('id', userId)
    .single()

  if (userError || !user) throw new Error('User not found')

  const balanceBefore = parseFloat(user.balance) || 0
  const balanceAfter = balanceBefore + amount

  const { error: updateError } = await supabase
    .from('users')
    .update({ balance: balanceAfter })
    .eq('id', userId)

  if (updateError) throw new Error('Error updating balance: ' + updateError.message)

  await createBalanceTransaction({
    user_id: userId,
    type: 'prize',
    amount: amount,
    balance_before: balanceBefore,
    balance_after: balanceAfter,
    participation_id: participationId,
    description
  })

  return balanceAfter
}

// ============================================================
// MERCADO PAGO - CREAR DEPOSITO
// ============================================================
app.post('/api/payments/deposit', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { amount } = req.body
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Monto inválido' })

    const accessToken = process.env.MERCADO_PAGO_ACCESS_TOKEN
    if (!accessToken) return res.status(500).json({ error: 'Mercado Pago no configurado' })

    const externalReference = `LC-${user.id}-${Date.now()}`

    const { data: payment, error: paymentError } = await supabase
      .from('payments')
      .insert([{
        user_id: user.id,
        provider: 'mercadopago',
        direction: 'deposit',
        amount: amount,
        status: 'pending',
        external_reference: externalReference
      }])
      .select()
      .single()

    if (paymentError) throw paymentError

    const origin = req.headers.origin || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'https://www.quinielacascarita.com.mx')
    const preference = {
      items: [{
        title: `Recarga de saldo La Cascarita - ${user.username}`,
        quantity: 1,
        currency_id: 'MXN',
        unit_price: parseFloat(amount)
      }],
      external_reference: externalReference,
      notification_url: `${origin}/api/webhooks/mercadopago`,
      back_urls: {
        success: `${origin}/dashboard?payment=success`,
        failure: `${origin}/dashboard?payment=failure`,
        pending: `${origin}/dashboard?payment=pending`
      },
      auto_return: 'approved'
    }

    const mpResponse = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(preference)
    })

    const mpData = await mpResponse.json()
    if (!mpResponse.ok) {
      throw new Error(mpData.message || 'Error creando preferencia en Mercado Pago')
    }

    await supabase
      .from('payments')
      .update({ provider_transaction_id: mpData.id, provider_metadata: mpData })
      .eq('id', payment.id)

    res.json({ init_point: mpData.init_point, payment_id: payment.id, external_reference: externalReference })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// SPEI - GENERAR REFERENCIA
// ============================================================
app.post('/api/payments/spei-request', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { amount } = req.body
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Monto inválido' })
    if (amount < 100) return res.status(400).json({ error: 'La recarga mínima es de $100 MXN' })

    const merchantId = process.env.OPENPAY_MERCHANT_ID
    const privateKey = process.env.OPENPAY_PRIVATE_KEY
    const baseUrl = (process.env.OPENPAY_BASE_URL || 'https://sandbox-api.openpay.mx/v1').replace(/\/$/, '')

    if (!merchantId || !privateKey) {
      return res.status(500).json({ error: 'Openpay no está configurado' })
    }

    const externalReference = `LC-SPEI-${user.id}-${Date.now()}`

    const chargeRes = await fetch(`${baseUrl}/${merchantId}/charges`, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${Buffer.from(`${privateKey}:`).toString('base64')}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        method: 'bank_account',
        amount: parseFloat(amount),
        currency: 'MXN',
        description: 'Recarga de saldo - La Cascarita',
        order_id: externalReference,
        send_email: false,
        confirm: false,
        customer: {
          name: user.username || 'Usuario',
          last_name: 'Cascarita',
          email: `${user.username || user.id}@lacascarita.mx`,
          phone_number: user.phone || '0000000000'
        }
      })
    })

    const charge = await chargeRes.json()
    if (!chargeRes.ok) {
      console.error('Openpay charge error:', charge)
      return res.status(502).json({ error: charge.description || 'Error al crear el cargo en Openpay' })
    }

    const { data: payment, error: paymentError } = await supabase
      .from('payments')
      .insert([{
        user_id: user.id,
        provider: 'spei',
        direction: 'deposit',
        amount: amount,
        status: 'pending',
        external_reference: externalReference,
        provider_metadata: {
          openpay_transaction_id: charge.id,
          clabe: charge.payment_method?.clabe
        }
      }])
      .select()
      .single()

    if (paymentError) throw paymentError

    res.json({
      payment_id: payment.id,
      external_reference: externalReference,
      reference: charge.payment_method?.name || '',
      amount: amount,
      bank_name: charge.payment_method?.bank || 'STP',
      clabe: charge.payment_method?.clabe || '',
      beneficiary: 'La Cascarita',
      message: 'Realiza la transferencia a la CLABE indicada con la referencia mostrada. Tu saldo se acreditará automáticamente cuando llegue el pago.'
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// SPEI MANUAL - DEPOSITO A CUENTA EMPRESARIAL
// ============================================================
const generateUniqueDepositAmount = async (baseAmount) => {
  for (let i = 0; i < 15; i++) {
    const cents = Math.floor(Math.random() * 99) + 1
    const amount = Math.round((baseAmount + cents / 100) * 100) / 100
    const { data } = await supabase
      .from('payments')
      .select('id')
      .eq('provider', 'spei_manual')
      .eq('status', 'pending')
      .eq('amount', amount)
      .limit(1)
    if (!data || data.length === 0) return amount
  }
  return null
}

const generateUniqueSpeiReference = async () => {
  for (let i = 0; i < 15; i++) {
    const ref = String(Math.floor(1000000 + Math.random() * 9000000))
    const { data } = await supabase
      .from('payments')
      .select('id')
      .eq('provider', 'spei_manual')
      .eq('status', 'pending')
      .eq('provider_metadata->>spei_reference', ref)
      .limit(1)
    if (!data || data.length === 0) return ref
  }
  return null
}

app.post('/api/payments/spei-manual', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { amount } = req.body
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Monto inválido' })
    if (amount < 100) return res.status(400).json({ error: 'La recarga mínima es de $100 MXN' })

    const clabe = process.env.DEPOSIT_CLABE
    if (!clabe) return res.status(500).json({ error: 'Cuenta de depósito no configurada' })

    const depositAmount = await generateUniqueDepositAmount(Math.floor(amount))
    const speiReference = await generateUniqueSpeiReference()
    if (!depositAmount || !speiReference) {
      return res.status(500).json({ error: 'No se pudo generar la referencia, intenta de nuevo' })
    }

    const externalReference = `LC-MAN-${user.id}-${Date.now()}`
    const { data: payment, error: paymentError } = await supabase
      .from('payments')
      .insert([{
        user_id: user.id,
        provider: 'spei_manual',
        direction: 'deposit',
        amount: depositAmount,
        status: 'pending',
        external_reference: externalReference,
        provider_metadata: {
          requested_amount: parseFloat(amount),
          spei_reference: speiReference,
          user_notified: false
        }
      }])
      .select()
      .single()

    if (paymentError) throw paymentError

    await sendAdminNotification('Nueva solicitud de recarga', [
      ['Usuario', user.username || user.id],
      ['Monto a depositar', `$${Number(depositAmount).toFixed(2)} MXN`],
      ['Referencia', speiReference],
      ['Acción', 'Esperando transferencia SPEI del usuario']
    ])

    res.json({
      payment_id: payment.id,
      external_reference: externalReference,
      reference: speiReference,
      amount: depositAmount,
      bank_name: process.env.DEPOSIT_BANK_NAME || 'BBVA',
      clabe,
      beneficiary: process.env.DEPOSIT_BENEFICIARY || 'La Cascarita',
      manual: true,
      message: 'Realiza la transferencia con la referencia y el monto exacto indicados. Tu saldo se acreditará cuando confirmemos la recepción.'
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

app.post('/api/payments/spei-notify', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { payment_id } = req.body
    if (!payment_id) return res.status(400).json({ error: 'payment_id requerido' })

    const { data: payment, error: findError } = await supabase
      .from('payments')
      .select('id, status, amount, provider_metadata')
      .eq('id', payment_id)
      .eq('user_id', user.id)
      .eq('provider', 'spei_manual')
      .single()

    if (findError || !payment) return res.status(404).json({ error: 'Depósito no encontrado' })
    if (payment.status !== 'pending') return res.status(400).json({ error: 'Este depósito ya no está pendiente' })

    const { error: updateError } = await supabase
      .from('payments')
      .update({
        provider_metadata: {
          ...payment.provider_metadata,
          user_notified: true,
          notified_at: new Date().toISOString()
        }
      })
      .eq('id', payment_id)

    if (updateError) throw updateError

    await sendAdminNotification('Recarga por verificar', [
      ['Usuario', user.username || user.id],
      ['Monto', `$${Number(payment.amount).toFixed(2)} MXN`],
      ['Referencia', payment.provider_metadata?.spei_reference || '-'],
      ['Acción', 'Verifica el abono en la banca y confirma en el panel']
    ])

    res.json({ message: 'Aviso registrado. Confirmaremos tu pago en breve.' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// WEBHOOK MERCADO PAGO
// ============================================================
app.post('/api/webhooks/mercadopago', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const body = req.body
    const topic = body.type || body.topic
    const paymentId = body.data?.id || body.id

    if (topic === 'payment' && paymentId) {
      const accessToken = process.env.MERCADO_PAGO_ACCESS_TOKEN
      const mpResponse = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      })
      const mpData = await mpResponse.json()

      if (mpData.status === 'approved') {
        const externalReference = mpData.external_reference

        const { data: payment, error: findError } = await supabase
          .from('payments')
          .select('*')
          .eq('external_reference', externalReference)
          .single()

        if (findError || !payment) {
          return res.status(200).json({ message: 'Pago no encontrado en sistema' })
        }

        if (payment.status !== 'paid') {
          await supabase
            .from('payments')
            .update({ status: 'paid', paid_at: new Date().toISOString(), provider_metadata: mpData })
            .eq('id', payment.id)

          await creditUserBalance(payment.user_id, parseFloat(payment.amount), payment.id, 'Recarga Mercado Pago')
        }
      }
    }

    res.status(200).json({ received: true })
  } catch (error) {
    res.status(200).json({ received: true, error: error.message })
  }
})

// ============================================================
// WEBHOOK OPENPAY (SPEI)
// ============================================================
app.post('/api/webhooks/openpay', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const body = req.body || {}

    // Verificación inicial: Openpay envía un código que debemos devolver
    if (body.verification_code) {
      return res.status(200).json({ verification_code: body.verification_code })
    }

    const type = body.type
    const transaction = body.transaction
    if (!transaction?.id && !transaction?.order_id) return res.status(200).json({ received: true })

    if (['charge.succeeded', 'transaction.succeeded', 'spei.received'].includes(type)) {
      const merchantId = process.env.OPENPAY_MERCHANT_ID
      const privateKey = process.env.OPENPAY_PRIVATE_KEY
      const baseUrl = (process.env.OPENPAY_BASE_URL || 'https://sandbox-api.openpay.mx/v1').replace(/\/$/, '')

      const authHeaders = { 'Authorization': `Basic ${Buffer.from(`${privateKey}:`).toString('base64')}` }
      let charge = null

      // Verificar el cargo contra la API; nunca confiar solo en el body del webhook
      if (transaction.id) {
        const verifyRes = await fetch(`${baseUrl}/${merchantId}/charges/${transaction.id}`, { headers: authHeaders })
        if (verifyRes.ok) charge = await verifyRes.json()
      }

      // Fallback: buscar el pago por order_id y verificar su cargo real
      if (!charge && transaction.order_id) {
        const { data: pending } = await supabase
          .from('payments')
          .select('provider_metadata')
          .eq('external_reference', transaction.order_id)
          .maybeSingle()
        const txId = pending?.provider_metadata?.openpay_transaction_id
        if (txId) {
          const verifyRes = await fetch(`${baseUrl}/${merchantId}/charges/${txId}`, { headers: authHeaders })
          if (verifyRes.ok) charge = await verifyRes.json()
        }
      }

      if (!charge || charge.status !== 'completed') {
        return res.status(200).json({ message: 'Cargo no completado' })
      }

      const externalReference = charge.order_id || transaction.order_id
      let { data: payment } = await supabase
        .from('payments')
        .select('*')
        .eq('external_reference', externalReference)
        .single()

      // Fallback: buscar por el id de transaccion de Openpay guardado en metadata
      if (!payment && transaction.id) {
        const { data: byTx } = await supabase
          .from('payments')
          .select('*')
          .eq('provider_metadata->>openpay_transaction_id', transaction.id)
          .maybeSingle()
        payment = byTx
      }

      if (!payment) {
        return res.status(200).json({ message: 'Pago no encontrado en sistema' })
      }

      if (payment.status !== 'paid') {
        await supabase
          .from('payments')
          .update({ status: 'paid', paid_at: new Date().toISOString(), provider_metadata: charge })
          .eq('id', payment.id)

        await creditUserBalance(payment.user_id, parseFloat(payment.amount), payment.id, 'Recarga SPEI confirmada')
      }
    }

    if (type === 'charge.failed' || type === 'charge.cancelled') {
      const externalReference = transaction.order_id
      if (externalReference) {
        await supabase
          .from('payments')
          .update({ status: 'failed' })
          .eq('external_reference', externalReference)
          .eq('status', 'pending')
      }
    }

    // Dispersiones (retiros): marcar pagado o reembolsar al usuario si falló
    if (['payout.succeeded', 'payout.failed', 'payout.cancelled'].includes(type)) {
      await applyPayoutResult(transaction.order_id, type === 'payout.succeeded')
    }

    res.status(200).json({ received: true })
  } catch (error) {
    res.status(200).json({ received: true, error: error.message })
  }
})

// ============================================================
// ADMIN CONFIRMAR SPEI
// ============================================================
app.get('/api/admin/pending-deposits', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { data: deposits, error } = await supabase
      .from('payments')
      .select('id, user_id, amount, status, created_at, paid_at, external_reference, provider_metadata, users ( username )')
      .eq('provider', 'spei_manual')
      .eq('direction', 'deposit')
      .order('created_at', { ascending: false })
      .limit(200)

    if (error) throw error

    const pending = (deposits || [])
      .filter(d => d.status === 'pending')
      .sort((a, b) => {
        const an = a.provider_metadata?.user_notified ? 0 : 1
        const bn = b.provider_metadata?.user_notified ? 0 : 1
        return an - bn
      })

    const history = (deposits || []).filter(d => d.status !== 'pending')

    res.json({ deposits: pending, history })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

app.post('/api/admin/reject-deposit', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { payment_id } = req.body
    if (!payment_id) return res.status(400).json({ error: 'payment_id requerido' })

    const { data: payment, error: findError } = await supabase
      .from('payments')
      .select('id, status')
      .eq('id', payment_id)
      .eq('provider', 'spei_manual')
      .eq('direction', 'deposit')
      .single()

    if (findError || !payment) return res.status(404).json({ error: 'Depósito no encontrado' })
    if (payment.status !== 'pending') return res.status(400).json({ error: 'Este depósito ya no está pendiente' })

    const { error: updateError } = await supabase
      .from('payments')
      .update({ status: 'failed' })
      .eq('id', payment_id)

    if (updateError) throw updateError

    res.json({ message: 'Depósito rechazado' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

app.post('/api/admin/confirm-spei', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { payment_id } = req.body
    if (!payment_id) return res.status(400).json({ error: 'payment_id requerido' })

    const { data: payment, error: findError } = await supabase
      .from('payments')
      .select('*')
      .eq('id', payment_id)
      .in('provider', ['spei', 'spei_manual'])
      .eq('direction', 'deposit')
      .single()

    if (findError || !payment) return res.status(404).json({ error: 'Pago no encontrado' })
    if (payment.status === 'paid') return res.status(400).json({ error: 'Pago ya confirmado' })

    await supabase
      .from('payments')
      .update({ status: 'paid', paid_at: new Date().toISOString() })
      .eq('id', payment.id)

    await creditUserBalance(payment.user_id, parseFloat(payment.amount), payment.id, 'Recarga SPEI confirmada')

    res.json({ message: 'Recarga SPEI confirmada exitosamente' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// CONSULTAR SALDO Y MOVIMIENTOS
// ============================================================
app.get('/api/balance', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    // Respaldo del webhook: acredita recargas SPEI ya pagadas en Openpay
    await reconcileSpeiPayments(user.id)

    const { data: userData, error: userError } = await supabase
      .from('users')
      .select('balance')
      .eq('id', user.id)
      .single()

    if (userError || !userData) return res.status(404).json({ error: 'Usuario no encontrado' })

    const { data: transactions, error: txError } = await supabase
      .from('user_balance_transactions')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(50)

    if (txError) throw txError

    const { data: participations, error: partError } = await supabase
      .from('participations')
      .select(`
        *,
        admin_jornadas ( type, name )
      `)
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(50)

    if (partError) throw partError

    res.json({
      balance: parseFloat(userData.balance) || 0,
      transactions: transactions || [],
      participations: participations || []
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// SOLICITAR RETIRO
// ============================================================
app.post('/api/withdrawals', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { amount, bank_name, account_number, clabe, card_holder, rfc } = req.body
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Monto inválido' })
    if (amount < 200) return res.status(400).json({ error: 'El retiro mínimo es de $200 MXN' })
    if (!card_holder) return res.status(400).json({ error: 'Falta el titular de la cuenta' })
    if (!isValidClabe(clabe)) return res.status(400).json({ error: 'CLABE inválida, verifica los 18 dígitos' })

    const rfcCheck = validateRfc(rfc)
    if (!rfcCheck.valid) return res.status(400).json({ error: rfcCheck.error })

    const { data: userData, error: userError } = await supabase
      .from('users')
      .select('balance')
      .eq('id', user.id)
      .single()

    if (userError || !userData) return res.status(404).json({ error: 'Usuario no encontrado' })

    const balance = parseFloat(userData.balance) || 0
    if (balance < amount) return res.status(400).json({ error: 'Saldo insuficiente' })

    // Límite de retiros por usuario en las últimas 24 horas
    const dailyLimit = parseFloat(process.env.MAX_DAILY_WITHDRAWAL || '10000')
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    const { data: recentWithdrawals } = await supabase
      .from('payments')
      .select('amount')
      .eq('user_id', user.id)
      .eq('direction', 'withdrawal')
      .in('status', ['pending', 'processing', 'paid'])
      .gte('created_at', since)

    const dailyTotal = (recentWithdrawals || []).reduce((acc, p) => acc + (Number(p.amount) || 0), 0)
    if (dailyTotal + amount > dailyLimit) {
      return res.status(400).json({ error: `Límite de retiro diario alcanzado. Máximo ${dailyLimit.toLocaleString('es-MX')} MXN cada 24 horas` })
    }

    const externalReference = `LC-WD-${user.id}-${Date.now()}`

    const { data: payment, error: paymentError } = await supabase
      .from('payments')
      .insert([{
        user_id: user.id,
        provider: 'spei',
        direction: 'withdrawal',
        amount: amount,
        status: 'pending',
        external_reference: externalReference,
        provider_metadata: { clabe, holder_name: card_holder, bank_name, beneficiary_rfc: rfcCheck.rfc }
      }])
      .select()
      .single()

    if (paymentError) throw paymentError

    const { data: withdrawal, error: withdrawError } = await supabase
      .from('withdrawals')
      .insert([{
        user_id: user.id,
        payment_id: payment.id,
        amount: amount,
        bank_name,
        account_number,
        clabe,
        card_holder,
        status: 'pending'
      }])
      .select()
      .single()

    if (withdrawError) throw withdrawError

    const newBalance = balance - amount
    await supabase
      .from('users')
      .update({ balance: newBalance })
      .eq('id', user.id)

    await createBalanceTransaction({
      user_id: user.id,
      type: 'withdrawal',
      amount: -amount,
      balance_before: balance,
      balance_after: newBalance,
      reference_id: payment.id,
      description: 'Retiro SPEI solicitado'
    })

    // Dispersión automática vía BBVA. Si falla por error técnico queda pendiente
    // para reintento manual desde el admin; si BBVA la rechaza, se reembolsa.
    // Con MANUAL_PAYOUTS=true los retiros quedan pendientes y el admin los
    // dispersa a mano desde su banca (modo beta sin API de pagos).
    if (process.env.MANUAL_PAYOUTS !== 'true' && bbvaConfigured()) {
      try {
        const { ok, status, data } = await createSpeiTransfer({
          clabe,
          beneficiaryName: card_holder,
          amount: parseFloat(amount),
          beneficiaryRfc: rfcCheck.rfc
        })

        if (ok) {
          const operationYear = (data.accountingDate || data.operationDate || '').slice(0, 4) || String(new Date().getFullYear())
          await supabase.from('payments').update({
            status: 'processing',
            provider_metadata: {
              ...payment.provider_metadata,
              bbva_transfer_id: data.id,
              bbva_sequence_reference: data.sequenceReference,
              bbva_tracking_id: data.entityId?.trackingId,
              bbva_application_id: data.entityId?.applicationId,
              bbva_operation_year: operationYear
            }
          }).eq('id', payment.id)
          await supabase.from('withdrawals').update({ status: 'processing' }).eq('id', withdrawal.id)

          return res.json({
            message: 'Retiro enviado a tu banco',
            withdrawal,
            payout_status: 'processing',
            tracking_id: data.entityId?.trackingId
          })
        }

        console.error('BBVA auto-dispatch rejected:', JSON.stringify(data))
        await applyPayoutResult(externalReference, false)
        const detail = bbvaErrorMessage(data) || `HTTP ${status}`
        return res.status(502).json({ error: `El banco rechazó el retiro (${detail}). Tu saldo fue devuelto.` })
      } catch (dispatchError) {
        console.error('BBVA auto-dispatch error:', dispatchError.message)
      }
    } else if (process.env.MANUAL_PAYOUTS !== 'true' && process.env.SIMULATE_PAYOUTS === 'true') {
      await supabase.from('payments').update({
        status: 'processing',
        provider_metadata: { ...payment.provider_metadata, simulated: true, payout_status: 'in_progress' }
      }).eq('id', payment.id)
      await supabase.from('withdrawals').update({ status: 'processing' }).eq('id', withdrawal.id)
      return res.json({ message: 'Retiro en proceso (simulado)', withdrawal, payout_status: 'in_progress' })
    }

    await sendAdminNotification('Retiro pendiente de dispersar', [
      ['Usuario', user.username || user.id],
      ['Titular', card_holder],
      ['CLABE', `****${clabe.slice(-6)}`],
      ['Monto', `$${Number(amount).toFixed(2)} MXN`],
      ['Acción', 'Dispersa desde tu banca y marca "Pagado manual" en el panel']
    ])

    res.json({ message: 'Retiro solicitado. Lo recibirás en tu banco una vez procesado.', withdrawal, payout_status: 'pending' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// ADMIN LISTAR RETIROS SIMULADOS (solo con SIMULATE_PAYOUTS=true)
// ============================================================
app.get('/api/admin/withdrawals', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin) return res.status(403).json({ error: 'Acceso denegado' })

    let { data, error } = await supabase
      .from('withdrawals')
      .select('id, payment_id, amount, clabe, card_holder, status, created_at')
      .in('status', ['pending', 'processing', 'paid', 'rejected'])
      .order('created_at', { ascending: false })
      .limit(50)

    if (error) throw error

    const paymentIds = (data || []).map(w => w.payment_id).filter(Boolean)
    const { data: payments } = paymentIds.length
      ? await supabase.from('payments').select('id, external_reference, status, provider_metadata').in('id', paymentIds)
      : { data: [] }

    // Sincronizar con BBVA los retiros dispersados que siguen en proceso
    await syncBbvaWithdrawalStatuses(payments)

    // Recargar por si el sync actualizó estados
    if ((payments || []).some(p => p.status === 'processing' && p.provider_metadata?.bbva_sequence_reference)) {
      const refreshed = await supabase
        .from('withdrawals')
        .select('id, payment_id, amount, clabe, card_holder, status, created_at')
        .in('status', ['pending', 'processing', 'paid', 'rejected'])
        .order('created_at', { ascending: false })
        .limit(50)
      if (!refreshed.error) data = refreshed.data
    }

    const metaByPayment = Object.fromEntries((payments || []).map(p => [p.id, p.provider_metadata]))
    const withdrawals = (data || []).map(w => ({
      ...w,
      simulated: !!metaByPayment[w.payment_id]?.simulated,
      dispersed: !!metaByPayment[w.payment_id]?.bbva_sequence_reference
    }))

    res.json({ withdrawals, simulate_enabled: process.env.SIMULATE_PAYOUTS === 'true', bbva_enabled: bbvaConfigured() })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// ADMIN SIMULAR RESULTADO DE RETIRO (solo con SIMULATE_PAYOUTS=true)
// ============================================================
app.post('/api/admin/simulate-payout', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    if (process.env.SIMULATE_PAYOUTS !== 'true') {
      return res.status(403).json({ error: 'Simulación deshabilitada' })
    }

    const admin = getAdminFromToken(req)
    if (!admin) return res.status(403).json({ error: 'Acceso denegado' })

    const { payment_id, result } = req.body
    if (!payment_id || !['paid', 'failed'].includes(result)) {
      return res.status(400).json({ error: "payment_id y result ('paid'|'failed') requeridos" })
    }

    const { data: payment } = await supabase
      .from('payments')
      .select('*')
      .eq('id', payment_id)
      .eq('direction', 'withdrawal')
      .maybeSingle()

    if (!payment) return res.status(404).json({ error: 'Retiro no encontrado' })
    if (!payment.provider_metadata?.simulated) {
      return res.status(400).json({ error: 'Este retiro no es simulado' })
    }

    await applyPayoutResult(payment.external_reference, result === 'paid')

    res.json({ message: `Resultado simulado: ${result}` })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// ADMIN DISPERSAR RETIRO POR SPEI (BBVA Business Payments)
// ============================================================
app.post('/api/admin/process-withdrawal', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin) return res.status(403).json({ error: 'Acceso denegado' })

    const { withdrawal_id } = req.body
    if (!withdrawal_id) return res.status(400).json({ error: 'withdrawal_id requerido' })

    const { data: withdrawal } = await supabase
      .from('withdrawals')
      .select('*')
      .eq('id', withdrawal_id)
      .maybeSingle()

    if (!withdrawal) return res.status(404).json({ error: 'Retiro no encontrado' })
    if (withdrawal.status !== 'pending') {
      return res.status(400).json({ error: 'Solo se pueden dispersar retiros pendientes' })
    }

    const { data: payment } = await supabase
      .from('payments')
      .select('*')
      .eq('id', withdrawal.payment_id)
      .single()

    if (!payment) return res.status(404).json({ error: 'Pago asociado no encontrado' })

    // Sin BBVA configurado: modo simulación si está habilitado
    if (!bbvaConfigured()) {
      if (process.env.SIMULATE_PAYOUTS !== 'true') {
        return res.status(500).json({ error: 'BBVA no está configurado' })
      }
      await supabase.from('payments').update({
        status: 'processing',
        provider_metadata: { ...payment.provider_metadata, simulated: true, payout_status: 'in_progress' }
      }).eq('id', payment.id)
      await supabase.from('withdrawals').update({ status: 'processing' }).eq('id', withdrawal.id)
      return res.json({ message: 'Retiro marcado como en proceso (simulado)' })
    }

    const { ok, status, data } = await createSpeiTransfer({
      clabe: withdrawal.clabe,
      beneficiaryName: withdrawal.card_holder,
      amount: parseFloat(withdrawal.amount),
      beneficiaryRfc: payment.provider_metadata?.beneficiary_rfc
    })

    if (!ok) {
      const detail = bbvaErrorMessage(data) || `Error BBVA HTTP ${status}`
      console.error('BBVA spei-transfer error:', JSON.stringify(data))
      return res.status(502).json({ error: `BBVA rechazó la dispersión: ${detail}` })
    }

    const operationYear = (data.accountingDate || data.operationDate || '').slice(0, 4) || String(new Date().getFullYear())

    await supabase.from('payments').update({
      status: 'processing',
      provider_metadata: {
        ...payment.provider_metadata,
        bbva_transfer_id: data.id,
        bbva_sequence_reference: data.sequenceReference,
        bbva_tracking_id: data.entityId?.trackingId,
        bbva_application_id: data.entityId?.applicationId,
        bbva_operation_year: operationYear
      }
    }).eq('id', payment.id)

    await supabase
      .from('withdrawals')
      .update({ status: 'processing', processed_by: admin.userId })
      .eq('id', withdrawal.id)

    res.json({
      message: 'Dispersión SPEI enviada a BBVA',
      tracking_id: data.entityId?.trackingId,
      sequence_reference: data.sequenceReference
    })
  } catch (error) {
    console.error('Error processing withdrawal:', error)
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// ADMIN MARCAR RETIRO COMO PAGADO/RECHAZADO MANUALMENTE
// (para dispersiones hechas a mano desde la banca empresarial)
// ============================================================
app.post('/api/admin/manual-payout', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin) return res.status(403).json({ error: 'Acceso denegado' })

    const { withdrawal_id, result } = req.body
    if (!withdrawal_id || !['paid', 'rejected'].includes(result)) {
      return res.status(400).json({ error: "withdrawal_id y result ('paid'|'rejected') requeridos" })
    }

    const { data: withdrawal } = await supabase
      .from('withdrawals')
      .select('*')
      .eq('id', withdrawal_id)
      .maybeSingle()

    if (!withdrawal) return res.status(404).json({ error: 'Retiro no encontrado' })
    if (!['pending', 'processing'].includes(withdrawal.status)) {
      return res.status(400).json({ error: 'Este retiro ya fue procesado' })
    }

    const { data: payment } = await supabase
      .from('payments')
      .select('*')
      .eq('id', withdrawal.payment_id)
      .single()

    if (!payment) return res.status(404).json({ error: 'Pago asociado no encontrado' })

    if (result === 'paid') {
      await supabase.from('payments').update({
        provider_metadata: { ...payment.provider_metadata, manual_payout: true }
      }).eq('id', payment.id)
    }

    await applyPayoutResult(payment.external_reference, result === 'paid')

    res.json({ message: result === 'paid' ? 'Retiro marcado como pagado' : 'Retiro rechazado y saldo reembolsado' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// ENVIAR QUINIELA
// ============================================================
app.post('/api/quinielas', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { type, selections } = req.body
    if (!type || !selections || Object.keys(selections).length === 0) {
      return res.status(400).json({ error: 'Datos incompletos' })
    }

    const typeMap = { 'media_semana': 'MS', 'fin_de_semana': 'FS', 'dominical': 'DO' }
    const typeShort = typeMap[type] || 'XX'

    const { data: jornada, error: jornadaError } = await supabase
      .from('admin_jornadas')
      .select('*')
      .eq('type', type)
      .eq('status', 'active')
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    if (jornadaError || !jornada) {
      const { data: latest } = await supabase
        .from('admin_jornadas')
        .select('status')
        .eq('type', type)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (latest && latest.status === 'inactive') {
        return res.status(400).json({ error: 'La quiniela está cerrada, ya no se aceptan pronósticos' })
      }
      return res.status(404).json({ error: 'No hay jornada activa para este tipo' })
    }

    const { data: partidos, error: partidosError } = await supabase
      .from('admin_jornada_partidos')
      .select('*')
      .eq('jornada_id', jornada.id)
      .order('position', { ascending: true })

    if (partidosError) throw partidosError
    if (!partidos || partidos.length === 0) return res.status(404).json({ error: 'La jornada no tiene partidos' })

    const closedJornada = await autoCloseJornadaIfNeeded(jornada, partidos)
    if (closedJornada.status !== 'active') {
      return res.status(400).json({ error: 'La quiniela está cerrada, ya no se aceptan pronósticos' })
    }

    const missing = partidos.some(p => !selections[p.match_id] || selections[p.match_id].length === 0)
    if (missing) return res.status(400).json({ error: 'Debes seleccionar al menos un resultado en cada partido' })

    const totalQuinielas = partidos.reduce((acc, p) => acc * (selections[p.match_id]?.length || 1), 1)
    if (totalQuinielas < 2) return res.status(400).json({ error: 'Mínimo 2 quinielas (al menos un doble)' })

    const costPerQuiniela = 10
    const totalAmount = totalQuinielas * costPerQuiniela

    const { data: userData, error: userError } = await supabase
      .from('users')
      .select('balance')
      .eq('id', user.id)
      .single()

    if (userError || !userData) return res.status(404).json({ error: 'Usuario no encontrado' })

    const currentBalance = parseFloat(userData.balance) || 0
    if (currentBalance < totalAmount) return res.status(400).json({ error: 'Saldo insuficiente' })

    const folioNum = Math.floor(Math.random() * 1000000).toString().padStart(6, '0')
    let folio = `LC-${typeShort}-${folioNum}`

    const { data: existing } = await supabase
      .from('participations')
      .select('id')
      .eq('folio', folio)
      .maybeSingle()

    if (existing) {
      folio = `LC-${typeShort}-${Math.floor(Math.random() * 1000000).toString().padStart(6, '0')}`
    }

    const { data: participation, error: partError } = await supabase
      .from('participations')
      .insert([{
        folio,
        user_id: user.id,
        jornada_id: jornada.id,
        payment_status: 'paid',
        participation_status: 'confirmed',
        payment_method: 'balance',
        payment_amount: totalAmount,
        payment_date: new Date().toISOString(),
        predictions_count: partidos.length,
        correct_predictions: 0,
        prize_amount: 0.00,
        prize_status: 'none'
      }])
      .select()
      .single()

    if (partError) throw partError

    const predictionsToInsert = partidos.flatMap(partido => {
      const matchSelections = selections[partido.match_id] || []
      return matchSelections.map(opt => {
        let prediction
        if (opt === 'local') prediction = 'home'
        else if (opt === 'empate') prediction = 'draw'
        else if (opt === 'visitante') prediction = 'away'
        else prediction = opt

        return {
          participation_id: participation.id,
          match_id: partido.id,
          prediction
        }
      })
    })

    const { error: predError } = await supabase
      .from('predictions')
      .insert(predictionsToInsert)

    if (predError) throw predError

    const createdParticipations = [participation]

    const newBalance = currentBalance - totalAmount
    await supabase.from('users').update({ balance: newBalance }).eq('id', user.id)

    await createBalanceTransaction({
      user_id: user.id,
      type: 'bet',
      amount: -totalAmount,
      balance_before: currentBalance,
      balance_after: newBalance,
      description: `Compra de ${totalQuinielas} quinielas en ${type}`
    })

    res.json({
      message: 'Quinielas enviadas correctamente',
      totalQuinielas,
      totalAmount,
      participations: createdParticipations
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// HISTORIAL DE PARTICIPACIONES
// ============================================================
app.get('/api/participations', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { data, error } = await supabase
      .from('participations')
      .select(`
        *,
        admin_jornadas ( type, name )
      `)
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })

    if (error) throw error

    const jornadaIds = [...new Set((data || []).map(p => p.jornada_id).filter(Boolean))]
    for (const jid of jornadaIds) {
      await syncJornadaResults(jid)
    }

    const { data: updated, error: updatedError } = await supabase
      .from('participations')
      .select(`
        *,
        admin_jornadas ( type, name )
      `)
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })

    if (updatedError) throw updatedError
    res.json({ participations: updated || [] })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// DETALLE DE PARTICIPACIÓN
// ============================================================
app.get('/api/participations/:id', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { id } = req.params
    if (!id) return res.status(400).json({ error: 'Falta el ID de la participación' })

    const { data: base, error: baseError } = await supabase
      .from('participations')
      .select('jornada_id')
      .eq('id', id)
      .eq('user_id', user.id)
      .single()

    if (baseError || !base) return res.status(404).json({ error: 'Participación no encontrada' })

    await syncJornadaResults(base.jornada_id)

    const { data: participation, error: partError } = await supabase
      .from('participations')
      .select(`
        *,
        admin_jornadas ( type, name )
      `)
      .eq('id', id)
      .eq('user_id', user.id)
      .single()

    if (partError || !participation) return res.status(404).json({ error: 'Participación no encontrada' })

    const { data: predictions, error: predError } = await supabase
      .from('predictions')
      .select('*')
      .eq('participation_id', participation.id)

    if (predError) throw predError

    const matchIds = (predictions || []).map(p => p.match_id)
    let matches = []

    if (matchIds.length > 0) {
      const { data: matchData, error: matchesError } = await supabase
        .from('admin_jornada_partidos')
        .select('*')
        .in('id', matchIds)
        .order('position', { ascending: true })

      if (matchesError) throw matchesError
      matches = matchData || []
    }

    const predictionsWithMatches = (predictions || []).map(pred => ({
      ...pred,
      match: matches.find(m => m.id === pred.match_id) || null
    }))

    res.json({
      participation,
      matches,
      predictions: predictionsWithMatches
    })
  } catch (error) {
    console.error('Error fetching participation detail:', error)
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// ACUMULADO DE BOLSAS (70% PREMIOS)
// ============================================================
app.get('/api/football/bag-prizes', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const types = ['media_semana', 'fin_de_semana', 'dominical']
    const bagLabels = {
      media_semana: 'Media Semana',
      fin_de_semana: 'Fin de Semana',
      dominical: 'Dominical'
    }
    const result = []

    for (const type of types) {
      let carryover = 0
      if (type !== 'dominical') {
        const { data: carry } = await supabase
          .from('prize_carryover')
          .select('amount')
          .eq('type', type)
          .maybeSingle()
        carryover = parseFloat(carry?.amount) || 0
      }

      const { data: jornada, error: jornadaError } = await supabase
        .from('admin_jornadas')
        .select('id, name, type, status')
        .eq('type', type)
        .in('status', ['active', 'inactive'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (jornadaError) throw jornadaError

      if (!jornada) {
        result.push({
          type,
          label: bagLabels[type],
          jornada_id: null,
          jornada_name: null,
          jornada_status: 'pending',
          total_collected: 0,
          prize_pool: carryover,
          first_place_prize: 0,
          second_place_prize: carryover,
          carryover,
          house_amount: 0,
          participations_count: 0,
          participants_count: 0,
          matches_count: 0
        })
        continue
      }

      const { data: partidos, error: partidosError } = await supabase
        .from('admin_jornada_partidos')
        .select('id')
        .eq('jornada_id', jornada.id)

      if (partidosError) throw partidosError

      const { data: participations, error: partError } = await supabase
        .from('participations')
        .select('payment_amount, user_id')
        .eq('jornada_id', jornada.id)
        .eq('participation_status', 'confirmed')

      if (partError) throw partError

      const totalCollected = (participations || []).reduce(
        (sum, p) => sum + (parseFloat(p.payment_amount) || 0),
        0
      )

      const basePool = round2(totalCollected * 0.7)
      const prizePool = basePool + carryover
      const firstPlacePrize = type === 'dominical' ? basePool : round2(basePool * 0.8)
      const secondPlacePrize = type === 'dominical' ? 0 : round2(basePool * 0.2 + carryover)
      const participantsCount = new Set((participations || []).map(p => p.user_id)).size

      result.push({
        type,
        label: bagLabels[type],
        jornada_id: jornada.id,
        jornada_name: jornada.name,
        jornada_status: jornada.status,
        total_collected: totalCollected,
        prize_pool: prizePool,
        first_place_prize: firstPlacePrize,
        second_place_prize: secondPlacePrize,
        carryover,
        house_amount: totalCollected * 0.3,
        participations_count: (participations || []).length,
        participants_count: participantsCount,
        matches_count: (partidos || []).length
      })
    }

    res.json(result)
  } catch (error) {
    console.error('Error fetching bag prizes:', error)
    res.status(500).json({ error: error.message })
  }
})

// Cierre automatico de bolsas: 30 minutos antes del primer partido
// la jornada pasa de 'active' a 'inactive' sin intervencion del admin.
// El cierre manual del admin sigue funcionando como opcion.
const autoCloseJornadaIfNeeded = async (jornada, partidos) => {
  try {
    if (!jornada || jornada.status !== 'active' || !partidos || partidos.length === 0) return jornada
    const firstTs = Math.min(...partidos.map(p => new Date(p.match_date).getTime()).filter(t => !isNaN(t)))
    if (!isFinite(firstTs)) return jornada
    const closesAt = firstTs - 30 * 60 * 1000
    // Si el admin reabrio la quiniela despues de su hora de cierre, se respeta
    // ese override manual y ya no se vuelve a cerrar automaticamente.
    if (jornada.updated_at && new Date(jornada.updated_at).getTime() > closesAt) return jornada
    if (Date.now() < closesAt) return jornada
    await supabase
      .from('admin_jornadas')
      .update({ status: 'inactive' })
      .eq('id', jornada.id)
      .eq('status', 'active')
    console.log('[autoClose] Jornada cerrada automaticamente:', jornada.id)
    await notifyJornadaParticipants(jornada, {
      title: 'Quiniela cerrada',
      body: `La quiniela ${jornada.name} cerró`,
      url: '/dashboard'
    })
    return { ...jornada, status: 'inactive' }
  } catch (e) {
    console.error('[autoClose] error:', e.message)
    return jornada
  }
}

const syncJornadaResults = async (jornada_id) => {
  try {
    console.log('[syncJornadaResults] start jornada_id:', jornada_id)
    const { data: matches } = await supabase
      .from('admin_jornada_partidos')
      .select('id, match_id, home_score, away_score, match_status, league_id, match_date, provider')
      .eq('jornada_id', jornada_id)

    console.log('[syncJornadaResults] matches found:', (matches || []).length)
    const pendingMatches = (matches || []).filter(m => m.home_score == null || m.away_score == null)
    console.log('[syncJornadaResults] pending matches:', pendingMatches.length)

    const getWinner = (h, a) => h === a ? 'draw' : h > a ? 'home' : 'away'
    const participationIds = new Set()

    if (pendingMatches.length > 0) {
      const API_FOOTBALL_KEY = process.env.API_FOOTBALL_KEY
      const API_SPORTS_KEY = process.env.FOOTBALL_API_SPORTS_KEY
      if (!API_FOOTBALL_KEY && !API_SPORTS_KEY) {
        console.warn('No football API key configured')
      } else {

        // Agrupar partidos pendientes por proveedor + fecha + liga: 1 llamada
        // a la API por grupo en vez de 1 por partido (ahorra cuota)
        const groups = new Map()
        for (const match of pendingMatches) {
          if (!match.league_id || !match.match_date) {
            console.log('[syncJornadaResults] missing league_id or match_date for match:', match.id)
            continue
          }
          const provider = match.provider || 'apifootball'
          // Agrupar por fecha en hora de Mexico (la API devuelve los eventos
          // fechados en su propia zona y puede diferir un dia del UTC)
          const date = new Date(match.match_date).toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })
          const key = `${provider}|${date}|${match.league_id}`
          if (!groups.has(key)) groups.set(key, { provider, date, league: match.league_id, matches: [] })
          groups.get(key).matches.push(match)
        }
        console.log('[syncJornadaResults] API calls needed (provider|date|league groups):', groups.size)

        for (const group of groups.values()) {
          let events = []
          try {
            if (group.provider === 'apisports') {
              if (!API_SPORTS_KEY) { console.warn('FOOTBALL_API_SPORTS_KEY not configured'); continue }
              const season = group.date.split('-')[0]
              const data = await sportsFetch(`/fixtures?league=${group.league}&season=${season}&date=${group.date}&timezone=America/Mexico_City`)
              events = (data || []).map(f => ({
                id: f.fixture?.id,
                status: f.fixture?.status?.short,
                home: f.goals?.home,
                away: f.goals?.away
              }))
            } else {
              if (!API_FOOTBALL_KEY) { console.warn('API_FOOTBALL_KEY not configured'); continue }
              const response = await fetch(`https://apiv3.apifootball.com/?action=get_events&from=${group.date}&to=${group.date}&league_id=${group.league}&timezone=America/Mexico_City&APIkey=${API_FOOTBALL_KEY}`)
              console.log('[syncJornadaResults] events fetch', group.date, 'league', group.league, '->', response.status)
              if (!response.ok) continue
              const data = await response.json()
              events = (Array.isArray(data) ? data : []).map(e => ({
                id: e.match_id,
                status: e.match_status,
                home: parseInt(e.match_hometeam_score, 10),
                away: parseInt(e.match_awayteam_score, 10)
              }))
            }
          } catch (e) {
            console.log('[syncJornadaResults] fetch error', group.provider, group.date, 'league', group.league, ':', e.message)
            continue
          }

          if (events.length === 0) {
            console.log('[syncJornadaResults] no events for', group.provider, group.date, 'league', group.league)
            continue
          }

          for (const match of group.matches) {
            const event = events.find(e => String(e.id) === String(match.match_id))
            if (!event) {
              console.log('[syncJornadaResults] match not found in events list:', match.match_id)
              continue
            }
            const finishedStatuses = ['FT', 'AET', 'PEN', 'Finished', 'FINISHED']
            // APIfootball a veces deja el status atorado en "90+" aunque el
            // partido ya termino: si pasaron mas de 3h del inicio y hay
            // marcador, se toma como finalizado.
            const staleStoppage = /^90/.test(event.status || '') &&
              Date.now() - new Date(match.match_date).getTime() > 3 * 60 * 60 * 1000
            if (!finishedStatuses.includes(event.status) && !staleStoppage) {
              console.log('[syncJornadaResults] match not finished:', match.match_id, 'status:', event.status)
              continue
            }

            const homeScore = parseInt(event.home, 10)
            const awayScore = parseInt(event.away, 10)
            if (isNaN(homeScore) || isNaN(awayScore)) {
              console.log('[syncJornadaResults] invalid scores, skip:', match.match_id)
              continue
            }

            const { error } = await supabase
              .from('admin_jornada_partidos')
              .update({ home_score: homeScore, away_score: awayScore, match_status: ['Finished', 'FINISHED'].includes(event.status) || staleStoppage ? 'FT' : event.status })
              .eq('id', match.id)
            if (error) {
              console.log('[syncJornadaResults] update match error:', error.message)
              continue
            }

            const result = getWinner(homeScore, awayScore)
            console.log('[syncJornadaResults] scored match:', match.match_id, homeScore, '-', awayScore, '->', result)

            const { data: predictions } = await supabase
              .from('predictions')
              .select('id, participation_id, prediction')
              .eq('match_id', match.id)

            for (const pred of (predictions || [])) {
              const isCorrect = pred.prediction === result
              await supabase
                .from('predictions')
                .update({ is_correct: isCorrect, points: isCorrect ? 1 : 0 })
                .eq('id', pred.id)
              participationIds.add(pred.participation_id)
            }
          }
        }
      }
    }

    const scoredMatches = (matches || []).filter(m => m.home_score != null && m.away_score != null)
    console.log('[syncJornadaResults] scored matches to validate:', scoredMatches.length)
    for (const match of scoredMatches) {
      console.log('[syncJornadaResults] validating scored match:', match.id, 'home:', match.home_score, 'away:', match.away_score)
      const result = getWinner(parseInt(match.home_score, 10), parseInt(match.away_score, 10))
      const { data: predictions } = await supabase
        .from('predictions')
        .select('id, participation_id, prediction')
        .eq('match_id', match.id)
      console.log('[syncJornadaResults] predictions for scored match:', match.id, 'count:', (predictions || []).length)
      for (const pred of (predictions || [])) {
        const isCorrect = pred.prediction === result
        console.log('[syncJornadaResults] scored pred:', pred.id, 'prediction:', pred.prediction, 'is_correct:', isCorrect)
        await supabase
          .from('predictions')
          .update({ is_correct: isCorrect, points: isCorrect ? 1 : 0 })
          .eq('id', pred.id)
        participationIds.add(pred.participation_id)
      }
    }

    const totalMatches = (matches || []).length
    console.log('[syncJornadaResults] total matches:', totalMatches)

    const { data: allParts } = await supabase
      .from('participations')
      .select('id')
      .eq('jornada_id', jornada_id)
    const pids = (allParts || []).map(p => p.id)
    console.log('[syncJornadaResults] participations to update:', pids.length)

    if (pids.length === 0) {
      await maybeAutoDistributePrizes(jornada_id)
      return
    }

    const { data: allPreds } = await supabase
      .from('predictions')
      .select('participation_id, match_id, is_correct')
      .in('participation_id', pids)
    const byPart = new Map()
    for (const p of (allPreds || [])) {
      if (!byPart.has(p.participation_id)) byPart.set(p.participation_id, new Map())
      const matchesMap = byPart.get(p.participation_id)
      const current = matchesMap.get(p.match_id) || false
      matchesMap.set(p.match_id, current || p.is_correct === true)
    }

    for (const pid of pids) {
      const matchesMap = byPart.get(pid) || new Map()
      const correct = [...matchesMap.values()].filter(Boolean).length
      console.log('[syncJornadaResults] update participation:', pid, 'correct:', correct, 'total:', totalMatches)
      await supabase
        .from('participations')
        .update({ correct_predictions: correct, predictions_count: totalMatches })
        .eq('id', pid)
    }

    await maybeAutoDistributePrizes(jornada_id)
  } catch (error) {
    console.error('Error syncing jornada results:', error)
  }
}

// ============================================================
// DISTRIBUCION DE PREMIOS
// ============================================================
// Reglas:
// - Bolsa = 70% de lo recaudado + acumulado del mismo tipo de jornada.
// - Media semana / fin de semana: 80% al 1er lugar, 20% al 2do lugar.
// - Dominical: todo el 70% al 1er lugar (sin 2do lugar ni acumulado).
// - Se cuenta por quiniela/folio (participacion), no por usuario:
//   cada ticket ganador recibe una parte independiente.
// - 1er lugar: quinielas con mas aciertos; se reparte en partes iguales.
// - 2do lugar: quinielas con la segunda mayor cantidad de aciertos;
//   se reparte entre ellas solo si son 20 o menos. Si son mas de 20
//   (o no hay 2do lugar), el 20% se acumula para la siguiente
//   jornada del mismo tipo.
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100

const distributeJornadaPrizes = async (jornada) => {
  const isDominical = jornada.type === 'dominical'

  const { data: matches, error: matchesError } = await supabase
    .from('admin_jornada_partidos')
    .select('id, home_score, away_score')
    .eq('jornada_id', jornada.id)

  if (matchesError) throw matchesError
  if (!matches || matches.length === 0) throw new Error('La jornada no tiene partidos')

  const pendingMatches = matches.filter(m => m.home_score == null || m.away_score == null)
  if (pendingMatches.length > 0) {
    throw new Error(`Aún hay ${pendingMatches.length} partido(s) sin resultado`)
  }

  const { data: participations, error: partError } = await supabase
    .from('participations')
    .select('id, folio, user_id, payment_amount, correct_predictions, created_at')
    .eq('jornada_id', jornada.id)
    .eq('participation_status', 'confirmed')

  if (partError) throw partError

  if (!participations || participations.length === 0) {
    await supabase
      .from('admin_jornadas')
      .update({ status: 'completed' })
      .eq('id', jornada.id)
    return { distributed: false, reason: 'Sin participaciones confirmadas' }
  }

  const totalCollected = participations.reduce((sum, p) => sum + (parseFloat(p.payment_amount) || 0), 0)

  let carryoverIn = 0
  let consecutiveCarryovers = 0
  if (!isDominical) {
    const { data: carry } = await supabase
      .from('prize_carryover')
      .select('amount, consecutive_count')
      .eq('type', jornada.type)
      .maybeSingle()
    carryoverIn = parseFloat(carry?.amount) || 0
    consecutiveCarryovers = parseInt(carry?.consecutive_count, 10) || 0
  }

  // El acumulado va directo a la bolsa del 2do lugar; el 1er lugar siempre se reparte (no acumula)
  const prizePool = round2(totalCollected * 0.7)
  const firstPlacePool = isDominical ? prizePool : round2(prizePool * 0.8)
  const secondPlacePool = isDominical ? 0 : round2(prizePool * 0.2 + carryoverIn)

  // Cada quiniela/folio cuenta de forma independiente
  const distinctScores = [...new Set(participations.map(p => p.correct_predictions || 0))].sort((a, b) => b - a)
  const firstScore = distinctScores[0]
  const secondScore = distinctScores.length > 1 ? distinctScores[1] : null

  const firstWinners = participations.filter(p => (p.correct_predictions || 0) === firstScore)
  const secondWinners = secondScore != null
    ? participations.filter(p => (p.correct_predictions || 0) === secondScore)
    : []

  // El 2do lugar exige al menos 1 acierto y maximo 20 folios empatados;
  // de lo contrario su bolsa (incluido el acumulado previo) pasa a la siguiente jornada.
  // Excepcion del reglamento: si la bolsa ya se acumulo 2 jornadas seguidas,
  // esta tercera se reparte obligatoriamente sin importar el numero de empatados.
  const forcePayout = consecutiveCarryovers >= 2
  const paySecondPlace = !isDominical && secondScore != null && secondScore > 0
    && secondWinners.length > 0 && (secondWinners.length <= 20 || forcePayout)
  const carryoverOut = isDominical ? 0 : (paySecondPlace ? 0 : secondPlacePool)
  const newConsecutiveCount = isDominical ? 0 : (paySecondPlace ? 0 : consecutiveCarryovers + 1)

  const firstPlaceShare = firstWinners.length > 0 ? round2(firstPlacePool / firstWinners.length) : 0
  const secondPlaceShare = paySecondPlace ? round2(secondPlacePool / secondWinners.length) : 0

  // El insert funciona como bloqueo de idempotencia: si la jornada ya
  // fue repartida (unique jornada_id), se aborta antes de pagar.
  const { data: distribution, error: distError } = await supabase
    .from('prize_distributions')
    .insert([{
      jornada_id: jornada.id,
      jornada_type: jornada.type,
      total_collected: round2(totalCollected),
      carryover_in: carryoverIn,
      prize_pool: prizePool,
      first_place_pool: firstPlacePool,
      second_place_pool: secondPlacePool,
      first_place_winners: firstWinners.length,
      second_place_winners: paySecondPlace ? secondWinners.length : 0,
      first_place_share: firstPlaceShare,
      second_place_share: secondPlaceShare,
      carryover_out: carryoverOut
    }])
    .select()
    .single()

  if (distError) {
    if (distError.code === '23505') return { distributed: false, alreadyDistributed: true }
    throw distError
  }

  try {
    for (const winner of firstWinners) {
      // El update condicional marca el folio como pagado antes de acreditar:
      // si un reintento lo encuentra ya pagado, se salta y evita doble abono.
      const { data: claimed } = await supabase
        .from('participations')
        .update({ position: 1, prize_amount: firstPlaceShare, prize_status: 'paid' })
        .eq('id', winner.id)
        .not('prize_status', 'in', '(paid,claimed)')
        .select('id')
      if (!claimed || claimed.length === 0) continue
      await creditPrizeBalance(winner.user_id, firstPlaceShare, winner.id, `Premio 1er lugar - ${jornada.name} - ${winner.folio}`)
    }

    if (paySecondPlace) {
      for (const winner of secondWinners) {
        const { data: claimed } = await supabase
          .from('participations')
          .update({ position: 2, prize_amount: secondPlaceShare, prize_status: 'paid' })
          .eq('id', winner.id)
          .not('prize_status', 'in', '(paid,claimed)')
          .select('id')
        if (!claimed || claimed.length === 0) continue
        await creditPrizeBalance(winner.user_id, secondPlaceShare, winner.id, `Premio 2do lugar - ${jornada.name} - ${winner.folio}`)
      }
    }

    if (!isDominical) {
      await supabase
        .from('prize_carryover')
        .upsert({ type: jornada.type, amount: carryoverOut, consecutive_count: newConsecutiveCount, updated_at: new Date().toISOString() }, { onConflict: 'type' })
    }

    await supabase
      .from('admin_jornadas')
      .update({ status: 'completed' })
      .eq('id', jornada.id)

    // Notificacion de resultado a cada participante (por usuario, agregando folios)
    try {
      const prizesByUser = new Map()
      const addPrize = (uid, place, amount) => {
        const cur = prizesByUser.get(uid) || { first: 0, second: 0 }
        if (place === 1) cur.first += amount
        else cur.second += amount
        prizesByUser.set(uid, cur)
      }
      for (const w of firstWinners) addPrize(w.user_id, 1, firstPlaceShare)
      if (paySecondPlace) for (const w of secondWinners) addPrize(w.user_id, 2, secondPlaceShare)

      const allUserIds = [...new Set(participations.map(p => p.user_id))]
      for (const uid of allUserIds) {
        const p = prizesByUser.get(uid)
        let body
        if (p?.first > 0 && p?.second > 0) body = `¡Ganaste $${(p.first + p.second).toFixed(2)} entre 1er y 2do lugar en ${jornada.name}!`
        else if (p?.first > 0) body = `¡Ganaste $${p.first.toFixed(2)} de 1er lugar en ${jornada.name}!`
        else if (p?.second > 0) body = `¡Ganaste $${p.second.toFixed(2)} de 2do lugar en ${jornada.name}!`
        else body = `Terminó ${jornada.name} — esta vez sin premio. ¡Suerte en la próxima!`
        await sendPushToUsers([uid], { title: 'Resultados de quiniela', body, url: '/dashboard' })
      }
    } catch (e) {
      console.error('[push] prize notifications error:', e.message)
    }
  } catch (payError) {
    // Permitir reintento: sin el registro de distribucion el bloqueo se libera
    await supabase.from('prize_distributions').delete().eq('id', distribution.id)
    throw payError
  }

  return {
    distributed: true,
    distribution,
    firstPlaceWinners: firstWinners.length,
    secondPlaceWinners: paySecondPlace ? secondWinners.length : 0,
    firstPlaceShare,
    secondPlaceShare,
    carryoverOut
  }
}

const maybeAutoDistributePrizes = async (jornada_id) => {
  try {
    const { data: allMatches } = await supabase
      .from('admin_jornada_partidos')
      .select('id, home_score, away_score')
      .eq('jornada_id', jornada_id)

    if (!allMatches || allMatches.length === 0) return

    const unfinished = allMatches.filter(m => m.home_score == null || m.away_score == null)
    if (unfinished.length > 0) return

    const { data: jornada } = await supabase
      .from('admin_jornadas')
      .select('*')
      .eq('id', jornada_id)
      .single()

    if (!jornada || jornada.status === 'completed') return

    const result = await distributeJornadaPrizes(jornada)
    console.log('[maybeAutoDistributePrizes] jornada:', jornada_id, 'result:', result)
  } catch (error) {
    console.error('Error auto-distributing prizes:', error)
  }
}

// ============================================================
// PARTICIPACIONES POR JORNADA PARA PANEL ADMIN (EXCEL)
// ============================================================
app.get('/api/admin/jornada-participations', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { type, jornada_id } = req.query
    if (!type && !jornada_id) return res.status(400).json({ error: 'Missing type or jornada_id parameter' })

    let jornada
    if (jornada_id) {
      const { data, error: jornadaError } = await supabase
        .from('admin_jornadas')
        .select('id, name, type, start_date, end_date, status')
        .eq('id', jornada_id)
        .maybeSingle()
      if (jornadaError) throw jornadaError
      jornada = data
    } else {
      const { data, error: jornadaError } = await supabase
        .from('admin_jornadas')
        .select('id, name, type, start_date, end_date, status')
        .eq('type', type)
        .in('status', ['active', 'inactive', 'completed'])
        .order('created_at', { ascending: false })
        .limit(1)
        .single()
      if (jornadaError && jornadaError.code !== 'PGRST116') throw jornadaError
      jornada = data
    }
    if (!jornada) return res.json({ jornada: null, matches: [], participations: [] })

    const { data: latestOfType } = await supabase
      .from('admin_jornadas')
      .select('id')
      .eq('type', jornada.type)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    jornada.is_latest = latestOfType?.id === jornada.id

    await syncJornadaResults(jornada.id)

    // syncJornadaResults puede haber repartido premios y marcado la jornada
    // como completed; releer el status para reflejar el estado real
    const { data: freshJornada } = await supabase
      .from('admin_jornadas')
      .select('status')
      .eq('id', jornada.id)
      .single()
    if (freshJornada) jornada.status = freshJornada.status

    const { data: matches, error: matchesError } = await supabase
      .from('admin_jornada_partidos')
      .select('*')
      .eq('jornada_id', jornada.id)
      .order('position', { ascending: true })

    if (matchesError) throw matchesError

    const { data: participations, error: partError } = await supabase
      .from('participations')
      .select('id, folio, user_id, payment_amount, predictions_count, correct_predictions, position, prize_amount, prize_status, created_at, users(username)')
      .eq('jornada_id', jornada.id)
      .eq('participation_status', 'confirmed')
      .order('created_at', { ascending: false })

    if (partError) throw partError

    const participationIds = (participations || []).map(p => p.id)
    let predictions = []

    if (participationIds.length > 0) {
      const { data: preds, error: predError } = await supabase
        .from('predictions')
        .select('id, participation_id, match_id, prediction, is_correct')
        .in('participation_id', participationIds)

      if (predError) throw predError
      predictions = preds || []
    }

    const participationsWithPredictions = (participations || []).map(p => ({
      ...p,
      predictions: predictions.filter(pred => pred.participation_id === p.id)
    }))

    const { data: distribution } = await supabase
      .from('prize_distributions')
      .select('*')
      .eq('jornada_id', jornada.id)
      .maybeSingle()

    // Si la jornada ya se repartio, prize_carryover contiene el acumulado
    // que salio hacia la siguiente jornada; el que aplico aqui es carryover_in
    let carryover = 0
    if (jornada.type !== 'dominical') {
      if (distribution) {
        carryover = parseFloat(distribution.carryover_in) || 0
      } else {
        const { data: carry } = await supabase
          .from('prize_carryover')
          .select('amount')
          .eq('type', jornada.type)
          .maybeSingle()
        carryover = parseFloat(carry?.amount) || 0
      }
    }

    res.json({
      jornada,
      matches: matches || [],
      participations: participationsWithPredictions,
      distribution: distribution || null,
      carryover
    })
  } catch (error) {
    console.error('Error fetching jornada participations:', error)
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// GANANCIAS DE LA CASA POR RANGO DE FECHAS
// ============================================================
app.get('/api/admin/earnings', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { from, to, type } = req.query

    let jornadaQuery = supabase
      .from('admin_jornadas')
      .select('id, name, type, start_date, end_date, status')
      .order('start_date', { ascending: false })

    if (from) jornadaQuery = jornadaQuery.gte('start_date', from)
    if (to) jornadaQuery = jornadaQuery.lte('start_date', to)
    if (type) jornadaQuery = jornadaQuery.eq('type', type)

    const { data: jornadas, error: jornadaError } = await jornadaQuery
    if (jornadaError) throw jornadaError

    const jornadaIds = (jornadas || []).map(j => j.id)
    let participations = []
    if (jornadaIds.length > 0) {
      const { data: parts, error: partError } = await supabase
        .from('participations')
        .select('jornada_id, user_id, payment_amount, prize_amount, prize_status')
        .in('jornada_id', jornadaIds)
        .eq('participation_status', 'confirmed')
      if (partError) throw partError
      participations = parts || []
    }

    const rows = (jornadas || []).map(j => {
      const parts = participations.filter(p => p.jornada_id === j.id)
      const collected = parts.reduce((s, p) => s + (parseFloat(p.payment_amount) || 0), 0)
      const prizesPaid = parts.reduce((s, p) => s + (p.prize_status === 'paid' ? (parseFloat(p.prize_amount) || 0) : 0), 0)
      return {
        jornada_id: j.id,
        name: j.name,
        type: j.type,
        status: j.status,
        start_date: j.start_date,
        quinielas: parts.length,
        participantes: new Set(parts.map(p => p.user_id)).size,
        collected: round2(collected),
        house: round2(collected * 0.3),
        prizes_paid: round2(prizesPaid)
      }
    })

    const totals = rows.reduce((acc, r) => ({
      quinielas: acc.quinielas + r.quinielas,
      collected: round2(acc.collected + r.collected),
      house: round2(acc.house + r.house),
      prizes_paid: round2(acc.prizes_paid + r.prizes_paid)
    }), { quinielas: 0, collected: 0, house: 0, prizes_paid: 0 })

    res.json({ rows, totals })
  } catch (error) {
    console.error('Error fetching earnings:', error)
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// HISTORIAL DE JORNADAS (LISTA CON RESUMEN)
// ============================================================
app.get('/api/admin/jornada-history', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { type } = req.query
    let query = supabase
      .from('admin_jornadas')
      .select('id, name, type, status, start_date, end_date, created_at')
      .order('created_at', { ascending: false })
      .limit(100)
    if (type) query = query.eq('type', type)

    const { data: jornadas, error: jornadasError } = await query
    if (jornadasError) throw jornadasError

    const ids = (jornadas || []).map(j => j.id)
    const stats = new Map()
    if (ids.length > 0) {
      const { data: parts } = await supabase
        .from('participations')
        .select('jornada_id, payment_amount')
        .in('jornada_id', ids)
        .eq('participation_status', 'confirmed')
      for (const p of (parts || [])) {
        const s = stats.get(p.jornada_id) || { count: 0, collected: 0 }
        s.count += 1
        s.collected += parseFloat(p.payment_amount) || 0
        stats.set(p.jornada_id, s)
      }
    }

    res.json({
      jornadas: (jornadas || []).map(j => ({
        ...j,
        participations_count: stats.get(j.id)?.count || 0,
        total_collected: stats.get(j.id)?.collected || 0
      }))
    })
  } catch (error) {
    console.error('Error fetching jornada history:', error)
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// CERRAR / REABRIR QUINIELA DE UNA JORNADA
// ============================================================
app.post('/api/admin/jornada-status', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { type, action } = req.body
    if (!type || !['media_semana', 'fin_de_semana', 'dominical'].includes(type)) {
      return res.status(400).json({ error: 'Tipo de jornada inválido' })
    }
    if (!['close', 'open'].includes(action)) {
      return res.status(400).json({ error: 'Acción inválida (close | open)' })
    }

    if (action === 'close') {
      const { data: jornada, error: findError } = await supabase
        .from('admin_jornadas')
        .select('*')
        .eq('type', type)
        .eq('status', 'active')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (findError) throw findError
      if (!jornada) return res.status(404).json({ error: 'No hay jornada activa para cerrar' })

      const { error } = await supabase
        .from('admin_jornadas')
        .update({ status: 'inactive' })
        .eq('id', jornada.id)

      if (error) throw error
      await notifyJornadaParticipants(jornada, {
        title: 'Quiniela cerrada',
        body: `La quiniela ${jornada.name} cerró`,
        url: '/dashboard'
      })
      return res.json({ message: 'Quiniela cerrada', jornada: { ...jornada, status: 'inactive' } })
    }

    // action === 'open': solo si no hay otra jornada activa del mismo tipo
    const { data: activeJornada, error: activeError } = await supabase
      .from('admin_jornadas')
      .select('id')
      .eq('type', type)
      .eq('status', 'active')
      .limit(1)
      .maybeSingle()

    if (activeError) throw activeError
    if (activeJornada) {
      return res.status(400).json({ error: 'Ya hay una jornada activa de este tipo' })
    }

    const { data: jornada, error: findError } = await supabase
      .from('admin_jornadas')
      .select('*')
      .eq('type', type)
      .eq('status', 'inactive')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (findError) throw findError
    if (!jornada) return res.status(404).json({ error: 'No hay jornada cerrada para reabrir' })

    const { error } = await supabase
      .from('admin_jornadas')
      .update({ status: 'active' })
      .eq('id', jornada.id)

    if (error) throw error
    await sendPushToAll({
      title: 'Quiniela reabierta',
      body: `La quiniela ${jornada.name} reabrió — puedes volver a jugar`,
      url: '/dashboard'
    })
    res.json({ message: 'Quiniela reabierta', jornada: { ...jornada, status: 'active' } })
  } catch (error) {
    console.error('Error updating jornada status:', error)
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// WEB PUSH: suscripcion del usuario autenticado
// ============================================================
app.get('/api/push/vapid-key', (req, res) => {
  res.json({ key: VAPID_PUBLIC || null })
})

// ============================================================
// CRON: barrido de jornadas para cierre automatico real
// Servicios externos (cron-job.org etc.) lo llaman cada 15 min
// ============================================================
app.get('/api/health', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  try {
    const { error } = await supabase.from('users').select('id', { count: 'exact', head: true })
    if (error) throw error
    res.json({ ok: true, time: new Date().toISOString() })
  } catch (error) {
    res.status(503).json({ ok: false, db: 'down' })
  }
})

app.get('/api/status', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  const t0 = Date.now()
  try {
    const { count: usersTotal } = await supabase
      .from('users')
      .select('id', { count: 'exact', head: true })

    const { count: pendingDeposits } = await supabase
      .from('payments')
      .select('id', { count: 'exact', head: true })
      .eq('provider', 'spei_manual')
      .eq('status', 'pending')

    const { count: pendingWithdrawals } = await supabase
      .from('withdrawals')
      .select('id', { count: 'exact', head: true })
      .in('status', ['pending', 'processing'])

    let lastSweep = null
    try {
      const { data: sweepRow } = await supabase
        .from('system_status')
        .select('value')
        .eq('key', 'last_sweep_at')
        .maybeSingle()
      lastSweep = sweepRow?.value || null
    } catch (_) { /* tabla aun no existe */ }

    const { data: jornadas } = await supabase
      .from('admin_jornadas')
      .select('id, name, type, status')
      .in('status', ['active', 'inactive'])
      .order('created_at', { ascending: false })

    const seenTypes = new Set()
    const current = (jornadas || []).filter(j => !seenTypes.has(j.type) && seenTypes.add(j.type))

    const jornadaSummaries = []
    let activeParticipants = 0
    let totalPrizePool = 0
    for (const j of current) {
      const { data: parts } = await supabase
        .from('participations')
        .select('payment_amount, user_id')
        .eq('jornada_id', j.id)
        .eq('participation_status', 'confirmed')
      const collected = (parts || []).reduce((s, p) => s + (parseFloat(p.payment_amount) || 0), 0)
      const participants = new Set((parts || []).map(p => p.user_id)).size
      activeParticipants += participants
      const pot = round2(collected * 0.7)
      totalPrizePool += pot
      jornadaSummaries.push({
        type: j.type,
        name: j.name,
        status: j.status,
        participants,
        prize_pool: pot
      })
    }

    res.json({
      ok: true,
      time: new Date().toISOString(),
      response_ms: Date.now() - t0,
      db: 'up',
      last_sweep_at: lastSweep,
      users_total: usersTotal || 0,
      pending_deposits: pendingDeposits || 0,
      pending_withdrawals: pendingWithdrawals || 0,
      active_participants: activeParticipants,
      total_prize_pool: round2(totalPrizePool),
      jornadas: jornadaSummaries
    })
  } catch (error) {
    console.error('Error en /api/status:', error)
    res.status(503).json({ ok: false, db: 'down', time: new Date().toISOString() })
  }
})

app.get('/api/cron/sweep-jornadas', async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET
    if (secret) {
      const given = req.query.secret || (req.headers.authorization || '').replace(/^Bearer /, '')
      if (given !== secret) return res.status(401).json({ error: 'No autorizado' })
    }

    const { data: jornadas } = await supabase
      .from('admin_jornadas')
      .select('*')
      .in('status', ['active', 'inactive'])

    const results = []
    for (const jornada of jornadas || []) {
      if (jornada.status === 'active') {
        const { data: partidos } = await supabase
          .from('admin_jornada_partidos')
          .select('match_date')
          .eq('jornada_id', jornada.id)
        const updated = await autoCloseJornadaIfNeeded(jornada, partidos)
        results.push({ name: jornada.name, status: updated.status })
        if (updated.status === 'inactive') {
          await syncJornadaResults(jornada.id)
        }
      } else {
        // inactive: sincronizar resultados; al completar marcadores reparte
        // premios y envia las notificaciones personalizadas sola.
        // Solo si su ultimo partido es reciente: jornadas viejas con datos
        // faltantes en la API quedan para el resultado manual del admin.
        const { data: partidos } = await supabase
          .from('admin_jornada_partidos')
          .select('match_date, home_score')
          .eq('jornada_id', jornada.id)
        const lastTs = Math.max(...(partidos || []).map(p => new Date(p.match_date).getTime()).filter(t => !isNaN(t)))
        const hasPending = (partidos || []).some(p => p.home_score == null)
        const isRecent = isFinite(lastTs) && (Date.now() - lastTs) < 3 * 24 * 3600 * 1000
        if (hasPending && isRecent) {
          await syncJornadaResults(jornada.id)
          results.push({ name: jornada.name, status: 'inactive', synced: true })
        } else {
          results.push({ name: jornada.name, status: 'inactive', synced: false })
        }
      }
    }

    try {
      await supabase
        .from('system_status')
        .upsert({ key: 'last_sweep_at', value: new Date().toISOString() })
    } catch (e) {
      console.error('[cron] no se pudo registrar last_sweep_at:', e.message)
    }

    res.json({ swept: results.length, results })
  } catch (error) {
    console.error('[cron] sweep error:', error)
    res.status(500).json({ error: 'Error en barrido' })
  }
})

app.post('/api/push/subscribe', async (req, res) => {
  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const subscription = req.body?.subscription
    const endpoint = subscription?.endpoint
    const p256dh = subscription?.keys?.p256dh
    const auth = subscription?.keys?.auth
    if (!endpoint || !p256dh || !auth) {
      return res.status(400).json({ error: 'Suscripción inválida' })
    }

    const { error } = await supabase
      .from('push_subscriptions')
      .upsert(
        { user_id: user.id, endpoint, p256dh, auth },
        { onConflict: 'endpoint' }
      )

    if (error) throw error
    res.json({ success: true })
  } catch (error) {
    console.error('push subscribe error:', error)
    res.status(500).json({ error: 'Error al guardar suscripción' })
  }
})

app.post('/api/push/unsubscribe', async (req, res) => {
  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const endpoint = req.body?.endpoint
    if (!endpoint) return res.status(400).json({ error: 'Endpoint requerido' })

    await supabase
      .from('push_subscriptions')
      .delete()
      .eq('endpoint', endpoint)
      .eq('user_id', user.id)

    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Error al eliminar suscripción' })
  }
})

// ============================================================
// ADMIN: RESULTADO MANUAL DE PARTIDO
// Para cuando API-Football no trae el marcador de un fixture
// ============================================================
app.post('/api/admin/set-match-result', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { matchId, home_score, away_score } = req.body
    const h = parseInt(home_score, 10)
    const a = parseInt(away_score, 10)
    if (!matchId || isNaN(h) || isNaN(a) || h < 0 || a < 0) {
      return res.status(400).json({ error: 'Marcador inválido' })
    }

    const { data: match, error: matchError } = await supabase
      .from('admin_jornada_partidos')
      .select('id, jornada_id')
      .eq('id', matchId)
      .single()
    if (matchError || !match) return res.status(404).json({ error: 'Partido no encontrado' })

    const { error } = await supabase
      .from('admin_jornada_partidos')
      .update({ home_score: h, away_score: a, match_status: 'FT' })
      .eq('id', matchId)
    if (error) throw error

    const result = h === a ? 'draw' : h > a ? 'home' : 'away'
    const { data: predictions } = await supabase
      .from('predictions')
      .select('id, participation_id, prediction')
      .eq('match_id', matchId)
    for (const pred of (predictions || [])) {
      const isCorrect = pred.prediction === result
      await supabase
        .from('predictions')
        .update({ is_correct: isCorrect, points: isCorrect ? 1 : 0 })
        .eq('id', pred.id)
    }

    // Recalcular aciertos de todas las participaciones de la jornada
    const { data: allParts } = await supabase
      .from('participations')
      .select('id')
      .eq('jornada_id', match.jornada_id)
    const pids = (allParts || []).map(p => p.id)
    const { data: jornadaMatches } = await supabase
      .from('admin_jornada_partidos')
      .select('id')
      .eq('jornada_id', match.jornada_id)
    const totalMatches = (jornadaMatches || []).length

    if (pids.length > 0) {
      const { data: allPreds } = await supabase
        .from('predictions')
        .select('participation_id, match_id, is_correct')
        .in('participation_id', pids)
      const byPart = new Map()
      for (const p of (allPreds || [])) {
        if (!byPart.has(p.participation_id)) byPart.set(p.participation_id, new Map())
        const matchesMap = byPart.get(p.participation_id)
        matchesMap.set(p.match_id, (matchesMap.get(p.match_id) || false) || p.is_correct === true)
      }
      for (const pid of pids) {
        const correct = [...(byPart.get(pid) || new Map()).values()].filter(Boolean).length
        await supabase
          .from('participations')
          .update({ correct_predictions: correct, predictions_count: totalMatches })
          .eq('id', pid)
      }
    }

    await maybeAutoDistributePrizes(match.jornada_id)

    res.json({ message: 'Resultado guardado', result })
  } catch (error) {
    console.error('Error setting manual match result:', error)
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// REPARTIR PREMIOS DE UNA JORNADA (MANUAL)
// ============================================================
app.post('/api/admin/distribute-prizes', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { type } = req.body
    if (!type || !['media_semana', 'fin_de_semana', 'dominical'].includes(type)) {
      return res.status(400).json({ error: 'Tipo de jornada inválido' })
    }

    const { data: jornada, error: jornadaError } = await supabase
      .from('admin_jornadas')
      .select('*')
      .eq('type', type)
      .in('status', ['active', 'inactive'])
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    if (jornadaError || !jornada) {
      return res.status(404).json({ error: 'No hay jornada pendiente para este tipo' })
    }

    await syncJornadaResults(jornada.id)

    const result = await distributeJornadaPrizes(jornada)

    if (result.alreadyDistributed) {
      const { data: existing } = await supabase
        .from('prize_distributions')
        .select('*')
        .eq('jornada_id', jornada.id)
        .single()
      return res.json({ message: 'Los premios de esta jornada ya fueron repartidos', alreadyDistributed: true, distribution: existing })
    }
    if (!result.distributed) {
      return res.status(400).json({ error: result.reason || 'No se pudo repartir' })
    }

    res.json({ message: 'Premios repartidos correctamente', ...result })
  } catch (error) {
    console.error('Error distributing prizes:', error)
    res.status(500).json({ error: error.message })
  }
})

app.get('/api/admin/users', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { data: users, error } = await supabase
      .from('users')
      .select('id, username, balance, created_at')
      .eq('role', 'user')
      .order('created_at', { ascending: false })

    if (error) throw error

    res.json({ users: users || [] })
  } catch (error) {
    console.error('Error fetching users:', error)
    res.status(500).json({ error: 'Error al obtener usuarios' })
  }
})

// Conciliación: resumen financiero (pasivo de usuarios vs efectivo esperado)
app.get('/api/admin/reconciliation', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const [
      { data: balances, error: balErr },
      { data: payments, error: payErr },
      { data: participations, error: partErr },
      { data: carryovers, error: carrErr },
      { data: houseWithdrawals, error: hwErr }
    ] = await Promise.all([
      supabase.from('users').select('balance').eq('role', 'user'),
      supabase.from('payments').select('direction, amount, status'),
      supabase.from('participations').select('payment_amount, prize_amount, prize_status').eq('payment_status', 'paid'),
      supabase.from('prize_carryover').select('amount'),
      supabase.from('house_withdrawals').select('amount')
    ])

    if (balErr) throw balErr
    if (payErr) throw payErr
    if (partErr) throw partErr
    if (carrErr) throw carrErr
    if (hwErr) throw hwErr

    const sum = (rows, fn) => (rows || []).reduce((acc, r) => acc + fn(r), 0)
    const r2 = n => Math.round(n * 100) / 100

    const userBalances = sum(balances, u => Number(u.balance) || 0)
    const depositsPaid = sum(payments, p => p.direction === 'deposit' && p.status === 'paid' ? Number(p.amount) : 0)
    const depositsPending = sum(payments, p => p.direction === 'deposit' && ['pending', 'processing'].includes(p.status) ? Number(p.amount) : 0)
    const withdrawalsPaid = sum(payments, p => p.direction === 'withdrawal' && p.status === 'paid' ? Number(p.amount) : 0)
    const withdrawalsProcessing = sum(payments, p => p.direction === 'withdrawal' && ['pending', 'processing'].includes(p.status) ? Number(p.amount) : 0)
    const quinielaSpend = sum(participations, p => Number(p.payment_amount) || 0)
    const prizesPaid = sum(participations, p => p.prize_status === 'paid' ? Number(p.prize_amount) || 0 : 0)
    const carryoverPending = sum(carryovers, c => Number(c.amount) || 0)
    const houseWithdrawn = sum(houseWithdrawals, w => Number(w.amount) || 0)

    res.json({
      user_balances: r2(userBalances),
      deposits_paid: r2(depositsPaid),
      deposits_pending: r2(depositsPending),
      withdrawals_paid: r2(withdrawalsPaid),
      withdrawals_processing: r2(withdrawalsProcessing),
      expected_cash: r2(depositsPaid - withdrawalsPaid - houseWithdrawn),
      quiniela_spend: r2(quinielaSpend),
      prizes_paid: r2(prizesPaid),
      prizes_pending: r2(Math.max(0, quinielaSpend * 0.7 - prizesPaid - carryoverPending)),
      carryover_pending: r2(carryoverPending),
      house_margin_gross: r2(quinielaSpend * 0.3),
      house_withdrawn: r2(houseWithdrawn),
      house_available: r2(quinielaSpend * 0.3 - houseWithdrawn)
    })
  } catch (error) {
    console.error('Error fetching reconciliation:', error)
    res.status(500).json({ error: 'Error al obtener conciliación' })
  }
})

// ============================================================
// ADMIN: RETIROS DE GANANCIA DE LA CASA (registro manual)
// ============================================================
app.get('/api/admin/house-withdrawals', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { data, error } = await supabase
      .from('house_withdrawals')
      .select('id, amount, note, created_at')
      .order('created_at', { ascending: false })
      .limit(50)
    if (error) throw error
    res.json({ entries: data || [] })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

app.post('/api/admin/house-withdrawals', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const amount = parseFloat(req.body.amount)
    const note = (req.body.note || '').toString().slice(0, 200) || null
    if (isNaN(amount) || amount <= 0) return res.status(400).json({ error: 'Monto inválido' })

    const { error } = await supabase
      .from('house_withdrawals')
      .insert({ amount, note })
    if (error) throw error
    res.json({ message: 'Retiro registrado' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

app.delete('/api/admin/house-withdrawals/:id', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const admin = getAdminFromToken(req)
    if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' })

    const { error } = await supabase
      .from('house_withdrawals')
      .delete()
      .eq('id', req.params.id)
    if (error) throw error
    res.json({ message: 'Retiro eliminado' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// ============================================================
// RANKING DE USUARIOS POR ACIERTOS
// ============================================================
// Leaderboard de la jornada actual por tipo (visible para usuarios logueados)
app.get('/api/jornada-leaderboard', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { type } = req.query
    if (!type) return res.status(400).json({ error: 'Falta el tipo de jornada' })

    const { data: jornada, error: jornadaError } = await supabase
      .from('admin_jornadas')
      .select('id, name, type, status')
      .eq('type', type)
      .in('status', ['active', 'inactive', 'completed'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (jornadaError) throw jornadaError
    if (!jornada) return res.json({ jornada: null, leaderboard: [] })

    await syncJornadaResults(jornada.id)

    const { data: parts, error: partsError } = await supabase
      .from('participations')
      .select('id, folio, user_id, correct_predictions, predictions_count, users(username)')
      .eq('jornada_id', jornada.id)
      .eq('participation_status', 'confirmed')
      .order('correct_predictions', { ascending: false })

    if (partsError) throw partsError

    // Dense ranking: empatados comparten lugar y el siguiente puntaje toma
    // el numero inmediato (1, 1, 2, 3), alineado con las posiciones de premio
    let lastScore = null
    let lastPos = 0
    const leaderboard = (parts || []).map((p) => {
      const score = p.correct_predictions || 0
      const pos = score === lastScore ? lastPos : lastPos + 1
      lastScore = score
      lastPos = pos
      return {
        participation_id: p.id,
        username: p.users?.username || 'Usuario',
        position: pos,
        correct: score,
        total: p.predictions_count || 0,
        is_mine: p.user_id === user.id
      }
    })

    res.json({ jornada, leaderboard })
  } catch (error) {
    console.error('Error fetching jornada leaderboard:', error)
    res.status(500).json({ error: 'Error al obtener el ranking' })
  }
})

// Detalle publico de una quiniela (para ver las quinielas de otros usuarios)
app.get('/api/participations/:id/public', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { id } = req.params
    if (!id) return res.status(400).json({ error: 'Falta el ID de la participación' })

    const { data: base, error: baseError } = await supabase
      .from('participations')
      .select('jornada_id')
      .eq('id', id)
      .single()

    if (baseError || !base) return res.status(404).json({ error: 'Participación no encontrada' })

    await syncJornadaResults(base.jornada_id)

    const { data: participation, error: partError } = await supabase
      .from('participations')
      .select(`
        id, user_id, jornada_id, payment_amount, correct_predictions, predictions_count,
        position, prize_amount, prize_status, created_at,
        admin_jornadas ( type, name, status ),
        users ( username )
      `)
      .eq('id', id)
      .single()

    if (partError || !participation) return res.status(404).json({ error: 'Participación no encontrada' })

    // Las quinielas de otros usuarios solo son visibles cuando la jornada ya cerró,
    // para evitar que se copien pronósticos mientras sigue abierta.
    if (participation.admin_jornadas?.status === 'active') {
      return res.status(403).json({ error: 'Los pronósticos se podrán ver cuando cierre la quiniela' })
    }

    const { data: predictions, error: predError } = await supabase
      .from('predictions')
      .select('*')
      .eq('participation_id', participation.id)

    if (predError) throw predError

    const matchIds = (predictions || []).map(p => p.match_id)
    let matches = []

    if (matchIds.length > 0) {
      const { data: matchData, error: matchesError } = await supabase
        .from('admin_jornada_partidos')
        .select('*')
        .in('id', matchIds)
        .order('position', { ascending: true })

      if (matchesError) throw matchesError
      matches = matchData || []
    }

    const predictionsWithMatches = (predictions || []).map(pred => ({
      ...pred,
      match: matches.find(m => m.id === pred.match_id) || null
    }))

    res.json({
      participation,
      matches,
      predictions: predictionsWithMatches
    })
  } catch (error) {
    console.error('Error fetching public participation detail:', error)
    res.status(500).json({ error: error.message })
  }
})

app.get('/api/ranking', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { data: users, error: usersError } = await supabase
      .from('users')
      .select('id, username')
      .eq('role', 'user')
    if (usersError) throw usersError

    const { data: parts, error: partsError } = await supabase
      .from('participations')
      .select('user_id, jornada_id, correct_predictions')
    if (partsError) throw partsError

    // Por usuario y jornada solo cuenta la quiniela con mas aciertos
    const bestPerJornada = new Map()
    for (const p of (parts || [])) {
      const key = `${p.user_id}|${p.jornada_id}`
      const hits = p.correct_predictions || 0
      if (hits > (bestPerJornada.get(key) || 0)) bestPerJornada.set(key, hits)
    }

    const byUser = new Map()
    for (const u of (users || [])) {
      byUser.set(u.id, { user_id: u.id, username: u.username, points: 0 })
    }
    for (const [key, hits] of bestPerJornada) {
      const userId = key.split('|')[0]
      const entry = byUser.get(userId)
      if (entry) {
        entry.points += hits
      } else {
        byUser.set(userId, { user_id: userId, username: 'Usuario', points: hits })
      }
    }

    const ranking = [...byUser.values()]
    ranking.sort((a, b) => b.points - a.points)

    let lastPts = null
    let lastPos = 0
    const ranked = ranking.map((u) => {
      const pos = u.points === lastPts ? lastPos : lastPos + 1
      lastPts = u.points
      lastPos = pos
      return { pos, ...u }
    })
    const my = ranked.find(r => r.user_id === user.id)

    res.json({ ranking: ranked, currentUser: my || null })
  } catch (error) {
    console.error('Error fetching ranking:', error)
    res.status(500).json({ error: 'Error al obtener ranking' })
  }
})

// ============================================================
// ESTADÍSTICAS DEL USUARIO
// ============================================================
app.get('/api/me/stats', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  res.setHeader('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') return res.status(200).end()

  try {
    const user = getUserFromToken(req)
    if (!user) return res.status(401).json({ error: 'No autorizado' })

    const { data: parts, error: partsError } = await supabase
      .from('participations')
      .select('id, jornada_id, correct_predictions, predictions_count')
      .eq('user_id', user.id)
    if (partsError) throw partsError

    const participationIds = (parts || []).map(p => p.id)
    const jornadaIds = [...new Set((parts || []).map(p => p.jornada_id))]

    const { data: jornadas, error: jornadasError } = await supabase
      .from('admin_jornadas')
      .select('id, type')
      .in('id', jornadaIds)
    if (jornadasError) throw jornadasError
    const jornadaType = new Map((jornadas || []).map(j => [j.id, j.type]))

    const { data: matches, error: matchesError } = await supabase
      .from('admin_jornada_partidos')
      .select('id, jornada_id, match_date, home_score, away_score')
      .in('jornada_id', jornadaIds)
    if (matchesError) throw matchesError
    const matchMap = new Map((matches || []).map(m => [m.id, m]))

    // Jornadas completamente resueltas: todos sus partidos tienen marcador.
    // Solo esas cuentan para la precision, para que quinielas en curso no bajen el promedio.
    const matchesByJornada = new Map()
    for (const m of (matches || [])) {
      if (!matchesByJornada.has(m.jornada_id)) matchesByJornada.set(m.jornada_id, [])
      matchesByJornada.get(m.jornada_id).push(m)
    }
    const resolvedJornadas = new Set(
      jornadaIds.filter(jid => {
        const list = matchesByJornada.get(jid) || []
        return list.length > 0 && list.every(m => m.home_score != null && m.away_score != null)
      })
    )
    const resolvedParts = (parts || []).filter(p => resolvedJornadas.has(p.jornada_id))

    const { data: preds, error: predsError } = await supabase
      .from('predictions')
      .select('id, participation_id, match_id, prediction, is_correct')
      .in('participation_id', participationIds)
    if (predsError) throw predsError

    const totalParticipations = (parts || []).length

    const totalCorrect = resolvedParts.reduce((s, p) => s + (p.correct_predictions || 0), 0)
    const totalMatches = resolvedParts.reduce((s, p) => s + (p.predictions_count || 0), 0)
    const globalAccuracy = totalMatches > 0 ? Math.round((totalCorrect / totalMatches) * 100) : 0

    const byMatch = new Map()
    for (const p of (preds || [])) {
      const m = matchMap.get(p.match_id)
      if (!m || m.home_score == null || m.away_score == null) continue
      if (!byMatch.has(p.match_id)) byMatch.set(p.match_id, { match: m, hasCorrect: false })
      const entry = byMatch.get(p.match_id)
      entry.hasCorrect = entry.hasCorrect || p.is_correct === true
    }
    const matchList = [...byMatch.values()].sort((a, b) => {
      const dateA = new Date(a.match.match_date || 0)
      const dateB = new Date(b.match.match_date || 0)
      return dateA - dateB
    })
    let bestStreak = 0
    let currentStreak = 0
    for (const item of matchList) {
      if (item.hasCorrect) {
        currentStreak++
        bestStreak = Math.max(bestStreak, currentStreak)
      } else {
        currentStreak = 0
      }
    }

    let quinielasWon = 0
    if (resolvedJornadas.size > 0) {
      const { data: allParts, error: allPartsError } = await supabase
        .from('participations')
        .select('user_id, jornada_id, correct_predictions')
        .in('jornada_id', [...resolvedJornadas])
      if (allPartsError) throw allPartsError
      const jornadaGroups = new Map()
      for (const p of (allParts || [])) {
        if (!jornadaGroups.has(p.jornada_id)) jornadaGroups.set(p.jornada_id, { max: -1, userCorrect: null })
        const g = jornadaGroups.get(p.jornada_id)
        if (p.correct_predictions > g.max) g.max = p.correct_predictions
        if (p.user_id === user.id) g.userCorrect = p.correct_predictions
      }
      for (const [_, g] of jornadaGroups) {
        if (g.userCorrect != null && g.max > 0 && g.userCorrect === g.max) quinielasWon++
      }
    }

    const dist = { home: 0, draw: 0, away: 0 }
    for (const p of (preds || [])) {
      if (dist[p.prediction] !== undefined) dist[p.prediction]++
    }
    const totalPreds = dist.home + dist.draw + dist.away

    // Metodo de mayor resto: garantiza que la suma sea exactamente 100
    const distribution = { home: 0, draw: 0, away: 0 }
    if (totalPreds > 0) {
      const items = ['home', 'draw', 'away'].map(k => {
        const raw = (dist[k] / totalPreds) * 100
        return { k, floor: Math.floor(raw), frac: raw - Math.floor(raw) }
      })
      items.sort((a, b) => b.frac - a.frac)
      let rest = 100 - items.reduce((s, i) => s + i.floor, 0)
      for (const item of items) {
        distribution[item.k] = item.floor + (rest > 0 ? 1 : 0)
        rest--
      }
    }

    const byType = {}
    for (const p of resolvedParts) {
      const type = jornadaType.get(p.jornada_id)
      if (!type) continue
      if (!byType[type]) byType[type] = { correct: 0, total: 0 }
      byType[type].correct += (p.correct_predictions || 0)
      byType[type].total += (p.predictions_count || 0)
    }
    const typeLabels = { media_semana: 'Media Semana', fin_de_semana: 'Fin de Semana', dominical: 'Dominical' }
    const performanceByType = {}
    for (const [type, typeName] of Object.entries(typeLabels)) {
      const d = byType[type] || { correct: 0, total: 0 }
      performanceByType[type] = d.total > 0 ? Math.round((d.correct / d.total) * 100) : 0
    }

    res.json({
      totalParticipations,
      globalAccuracy,
      bestStreak,
      quinielasWon,
      distribution,
      performanceByType
    })
  } catch (error) {
    console.error('Error fetching user stats:', error)
    res.status(500).json({ error: 'Error al obtener estadísticas' })
  }
})

export default async function handler(req, res) {
  try {
    await new Promise((resolve, reject) => {
      app(req, res, (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
  } catch (error) {
    res.status(500).json({
      error: 'Error interno del servidor: ' + (error.message || 'Unknown error'),
      stack: error.stack || 'No stack'
    })
  }
}
