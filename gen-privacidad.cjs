const { jsPDF } = require('jspdf')

const doc = new jsPDF({ unit: 'mm', format: 'a4' })
const pageWidth = doc.internal.pageSize.getWidth()
const margin = 20
const maxWidth = pageWidth - margin * 2
let y = 20

const title = (text) => {
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(15)
  const lines = doc.splitTextToSize(text, maxWidth)
  doc.text(lines, margin, y)
  y += lines.length * 7 + 4
}

const section = (text) => {
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(11)
  doc.text(text, margin, y)
  y += 6
  doc.setFont('helvetica', 'normal')
  doc.setFontSize(10)
}

const body = (text) => {
  doc.setFont('helvetica', 'normal')
  doc.setFontSize(10)
  const lines = doc.splitTextToSize(text, maxWidth)
  if (y + lines.length * 5 > 280) {
    doc.addPage()
    y = 20
  }
  doc.text(lines, margin, y)
  y += lines.length * 5 + 5
}

title('POLÍTICA DE PRIVACIDAD Y TRATAMIENTO DE DATOS')

section('1. Identidad del responsable.')
body('La Cascarita, con domicilio de operaciones en San Nicolás de los Garza, Nuevo León, México, es responsable del tratamiento y protección de sus datos personales.')

section('2. Datos Personales Recabados.')
body('Para la prestación del servicio, la plataforma recaba los siguientes datos:\n- Nombre completo.\n- Correo electrónico y número de teléfono (para autenticación y avisos de cuenta).\n- Datos bancarios (Clave CLABE interbancaria, requerida exclusivamente para la dispersión de retiros y premios).\n- Identificación oficial (únicamente en procesos de verificación de seguridad de cuenta).')

section('3. Finalidades del Tratamiento de Datos.')
body('Finalidades primarias: creación de cuenta de usuario, procesamiento de quinielas, abono de premios, ejecución de retiros vía SPEI y soporte al cliente.\nFinalidades secundarias: envío de notificaciones de apertura de jornadas, montos de bolsas acumuladas y promociones vía WhatsApp, correo electrónico o notificaciones de la aplicación.')

section('4. Transferencia de Datos.')
body('La Cascarita no venderá ni transferirá sus datos personales a terceros no relacionados con la operación. Sus datos bancarios y transaccionales únicamente se comparten con la entidad de la pasarela de pagos autorizada para la ejecución de las transferencias electrónicas SPEI.')

section('5. Derechos ARCO (Acceso, Rectificación, Cancelación y Oposición).')
body('El usuario puede ejercer en cualquier momento sus derechos ARCO respecto al manejo de sus datos personales, conforme a la Ley Federal de Protección de Datos Personales en Posesión de los Particulares.\n\nCanal oficial para solicitudes ARCO: el canal de WhatsApp de soporte oficial publicado en el sitio web, indicando en su mensaje el nombre del titular, el correo registrado en su cuenta y el derecho que desea ejercer (acceso, rectificación, cancelación u oposición).\n\nLa Cascarita dará respuesta a su solicitud en un plazo máximo de 20 días hábiles contados a partir de su recepción y, en caso de resultar procedente, se hará efectiva dentro de los 15 días hábiles siguientes a la respuesta.')

section('6. Uso de Cookies y Almacenamiento Local.')
body('Esta plataforma utiliza únicamente cookies técnicas estrictamente necesarias para su funcionamiento: mantener la sesión de su cuenta de forma segura (cookies HttpOnly que no son accesibles por scripts de terceros) y recordar preferencias de la aplicación mediante el almacenamiento local de su navegador.\n\nNo utilizamos cookies de publicidad, analítica ni rastreo de terceros. Al continuar navegando en el sitio, usted acepta el uso de estas cookies técnicas. Puede desactivarlas en la configuración de su navegador, aunque ello impedirá iniciar sesión en la plataforma.')

section('7. Cambios a la Política de Privacidad.')
body('Cualquier cambio a la presente política será publicado en esta misma dirección electrónica y, si los cambios son sustanciales, se notificará a los usuarios registrados a través de la aplicación o su correo registrado.')

doc.save('public/privacidad.pdf')
console.log('privacidad.pdf regenerado')
