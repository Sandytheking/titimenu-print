const { printer: ThermalPrinter, types: PrinterTypes, BreakLine } = require('node-thermal-printer')
const { cronometro } = require('./tiempos')
const { exec, spawn } = require('child_process')
const { promisify } = require('util')
const fs = require('fs')
const path = require('path')
const execAsync = promisify(exec)

// Método de pago TOLERANTE al desfase de versiones web↔bridge. Si el valor es un
// crudo conocido (cash/card/transfer/mixed) lo traduce; si NO lo reconoce (p.ej.
// ya viene en español desde un web nuevo, o un método futuro) lo imprime TAL CUAL.
// Nunca coacciona un valor real a "Efectivo" (eso imprimía dinero falso). Solo el
// vacío/ausente cae al default histórico.
/**
 * La línea de pago del recibo. Una PRE-CUENTA (la cuenta de una mesa abierta, antes de cobrar) no lleva forma de
 * pago: sin la marca, el vacío caía al «Efectivo» histórico y el cliente veía «Pago: Efectivo» en una cuenta que
 * todavía no había pagado (Mi Hacienda, MX, 2026-12-08). La marca `precuenta` la manda quien imprime la pre-cuenta.
 */
function lineaPago(order, payMethod) {
  return order && order.precuenta === true ? 'PRE-CUENTA (sin cobrar)' : `Pago: ${payMethod}`
}

function translatePaymentMethod(raw) {
  const v = (raw == null ? '' : String(raw)).trim()
  switch (v.toLowerCase()) {
    case 'cash':     return 'Efectivo'
    case 'card':     return 'Tarjeta'
    case 'transfer': return 'Transferencia'
    case 'mixed':    return 'Mixto'
    default:         return v || 'Efectivo'
  }
}

const Store = require('electron-store')
const store = new Store()
const { BrowserWindow, Notification } = require('electron')
const { ensureQueueHealthy, vigilarColas } = require('./printQueue')
const { enviarPorHost } = require('./spoolerWin')
const { esBluetooth, listarBluetooth, enviarPorBluetooth } = require('./bluetooth')

/**
 * ¿Este trabajo va por el modo «Sistema OS / HTML»? Una impresora Bluetooth NUNCA: no es una
 * impresora del sistema, es un puerto serie, y solo entiende ESC/POS. Sin esta excepción, con
 * el modo sistema elegido para OTRA impresora el ticket de la Bluetooth se mandaría a una cola
 * que no existe.
 */
function modoSistema(printMode, printerName) {
  return printMode === 'system' && !esBluetooth(printerName)
}

// Descartar trabajos encolados no puede ser silencioso: son ventas ya cobradas cuyo
// recibo no va a salir nunca. Va al log y a una notificación del sistema, porque quien
// tiene que enterarse está en la caja, no mirando la consola.
/**
 * Impresoras que este equipo ha usado, y trabajos en vuelo.
 *
 * La vigilancia de colas necesita saber las dos cosas: a quién mirar, y si puede mirar
 * ahora mismo sin arriesgarse a purgar un trabajo que está saliendo. Se llenan solas al
 * imprimir, así que no hay que cablear la configuración hasta aquí.
 */
const impresorasVistas = new Set()
let trabajosEnCurso = 0

function logQueue(message) {
  console.warn(`[printQueue] ${message}`)
  try {
    new Notification({ title: 'TitiMenu — impresión', body: message }).show()
  } catch {}
}

const TEST_MODE = false
const os = require('os')
const TEST_FILE = process.platform === 'win32'
  ? path.join(os.tmpdir(), 'titimenu-print-test.txt')
  : '/tmp/titimenu-print-test.txt'

const TEST_FILE_HTML = process.platform === 'win32'
  ? path.join(os.tmpdir(), 'titimenu-print-test.html')
  : '/tmp/titimenu-print-test.html'

const TEST_PRINTER_NAME = 'TEST_MODE'

// ─── Test mode: write text to file and show notification ─────────────────────

function writeTestOutput(lines) {
  // Mismo saneo que el camino real: si el modo test no saneara, el careo mentiría.
  lines = lines.map(sanitizeForThermal)
  const separator = '\n' + '='.repeat(40) + '\n'
  const timestamp = `[${new Date().toLocaleString('es-DO')}]`
  const content = timestamp + '\n' + lines.join('\n') + '\n'

  // Append so multiple orders accumulate in the file
  fs.appendFileSync(TEST_FILE, separator + content)
}

function isTestMode(printerName) {
  return TEST_MODE || printerName === TEST_PRINTER_NAME
}

// ─── Printer discovery ────────────────────────────────────────────────────────

async function getUSBPrinters() {
  const printers = []
  const platform = process.platform

  try {
    if (platform === 'darwin') {
      const { stdout } = await execAsync("lpstat -p 2>/dev/null | awk '{print $2}' || echo ''")
      stdout.split('\n').forEach(name => {
        name = name.trim()
        if (name) printers.push({ name, displayName: name })
      })
    } else if (platform === 'win32') {
      const { stdout } = await execAsync('wmic printer get Name /format:list 2>nul')
      stdout.split('\n').forEach(line => {
        const name = line.replace(/^Name=/, '').trim()
        if (name) printers.push({ name, displayName: name })
      })
    } else {
      const { stdout } = await execAsync("lpstat -p 2>/dev/null | awk '{print $2}' || echo ''")
      stdout.split('\n').forEach(name => {
        name = name.trim()
        if (name) printers.push({ name, displayName: name })
      })
    }
  } catch (err) {
    console.error('Error listing printers:', err.message)
  }

  // Las Bluetooth emparejadas no son impresoras del sistema: se listan aparte (bluetooth.js).
  printers.push(...await listarBluetooth())

  // Always append test mode option at the end
  printers.push({ name: TEST_PRINTER_NAME, displayName: 'Modo prueba (sin impresora)' })

  return printers
}

// ─── Formatting helpers ───────────────────────────────────────────────────────

function pad(str, len, right = false) {
  str = String(str || '')
  if (str.length >= len) return str.substring(0, len)
  const padding = ' '.repeat(len - str.length)
  return right ? padding + str : str + padding
}

/**
 * El ancho del papel térmico, en COLUMNAS, y las dos reglas que se dibujan con él.
 *
 * ## Por qué existe
 * Las plantillas térmicas tenían `const W = 32` a mano, y 32 columnas es papel de
 * **58 mm**. En un rollo de 80 mm el texto ocupaba dos tercios y los importes alineados
 * a la derecha caían en el medio: el `paperWidth` de la configuración no lo leía nadie en
 * esta rama (la de HTML sí, en `getReceiptStyles`).
 *
 * 48 columnas es fuente A en 80 mm (576 puntos de cabeza / 12 por carácter); 32 lo es en
 * 58 mm (384 / 12). Los renglones de «concepto … importe» los arma `renglonImporte`, que
 * alinea a la derecha y envuelve; **no se parte el ancho en dos mitades fijas** —ese
 * patrón (`pad(x, W/2) + pad(y, W/2, true)`) era el que recortaba o desbordaba en cuanto
 * el texto crecía—.
 *
 * ## Por qué hace falta `explicito` y no basta `paperWidth`
 * El bridge **se autoactualiza solo en Windows**, así que un cambio de ancho le cambia el
 * papel a todos los negocios a la vez, sin que nadie lo pida. Y hasta la 2.1.0 TODOS
 * imprimían a 32 columnas pasara lo que pasara, así que el `paperWidth` guardado no
 * significa «elegí este ancho»: significa «esto es lo que tenía el desplegable».
 *
 * Peor: **`store.has('paperWidth')` no sirve para distinguirlo.** `save-config` escribe
 * siempre la clave con lo que manda el formulario, y el desplegable arranca en `80mm`,
 * así que cualquier negocio que haya guardado la configuración alguna vez —es decir,
 * todos, porque hay que guardar la impresora para usar el bridge— tiene `80mm` escrito
 * sin haberlo pensado nunca. La intención no quedó registrada en ninguna parte y no se
 * puede reconstruir hacia atrás.
 *
 * Por eso: **sin marca explícita, 32 columnas** —el comportamiento de siempre, idéntico
 * al que ese negocio ya conoce— y 48 sólo cuando `paperWidthExplicit` dice que alguien
 * pasó por la configuración y la guardó. Un negocio en 58 mm da 32 por los dos caminos,
 * así que para él nada cambia nunca.
 */
function anchoTermico(paperWidth, explicito) {
  const W = (explicito && paperWidth !== '58mm') ? 48 : 32
  return { W, LINE: '='.repeat(W), DASH: '-'.repeat(W) }
}

/**
 * Un renglón de «concepto a la izquierda, importe a la derecha» que SIEMPRE cabe.
 *
 * ## Por qué no basta con rellenar de espacios
 * Las ocho plantillas hacían `left + ' '.repeat(Math.max(1, W - left - right)) + right`.
 * Ese `max(1, …)` garantiza un espacio de separación, pero **a cambio deja que el renglón
 * se pase del ancho**: con un nombre largo, 23 + 1 + 9 = 33 columnas en un papel de 32, y
 * la térmica envuelve el sobrante a la línea siguiente. El importe aparece solo en el
 * renglón de abajo, que en un documento fiscal se lee como otra cosa.
 *
 * Se vio midiendo los bytes reales de `1x Pizza Pepperoni Pers` + `RD$690.00`: 33
 * columnas. Es el mismo síntoma que la regla de `=` que se pasaba un carácter, y por eso
 * se arregla aquí y no en cada plantilla.
 *
 * ## Y NO se recorta: se envuelve
 * La primera versión recortaba el concepto, y en el papel real se perdió medio producto:
 * «1x Hamburguesas (Belcon, Papas Frita,» sin «Doble Carne, Refresco, Jugo de naranja».
 * En una comanda eso es comida mal preparada y en un recibo es una reclamación. Lo que se
 * imprime no puede perder caracteres NUNCA.
 *
 * Así que el concepto **envuelve** a las líneas siguientes con sangría, y el importe se
 * queda en la PRIMERA —es el dato que se busca con el dedo, y además así un concepto de
 * tres líneas no parece tres productos—. Devuelve un array de líneas, no una.
 */
function renglonImporte(left, right, W) {
  const imp = String(right)
  const texto = String(left)
  const sitio = W - imp.length - 1          // 1 columna de separación mínima
  const alinear = (t) => t + ' '.repeat(Math.max(1, W - t.length - imp.length)) + imp

  if (texto.length <= sitio) return [alinear(texto)]

  // No cabe: ENVUELVE. El importe se queda en la primera línea —es lo que el cliente
  // busca con el dedo— y el concepto sigue debajo con sangría, para que se lea como
  // continuación y no como otro producto.
  const SANGRIA = '   '
  const partes = []
  let actual = ''
  const limite = () => (partes.length === 0 ? sitio : W - SANGRIA.length)
  for (const palabra of texto.split(' ')) {
    const cand = actual ? `${actual} ${palabra}` : palabra
    if (cand.length <= limite()) { actual = cand; continue }
    if (actual) { partes.push(actual); actual = '' }
    // Una sola palabra más larga que la línea (un nombre sin espacios): se trocea, que
    // es lo único que se puede hacer sin perder caracteres.
    let resto = palabra
    while (resto.length > limite()) {
      partes.push(resto.slice(0, limite()))
      resto = resto.slice(limite())
    }
    actual = resto
  }
  if (actual) partes.push(actual)

  return [alinear(partes[0]), ...partes.slice(1).map(p => SANGRIA + p)]
}


/** El ancho que toca a ESTE equipo según su configuración guardada. */
function anchoTermicoDeLaConfig() {
  return anchoTermico(
    store.get('paperWidth', '80mm'),
    store.get('paperWidthExplicit', false),
  )
}

function center(str, width = 32) {
  str = String(str || '')
  if (str.length >= width) return str
  const total = width - str.length
  const left = Math.floor(total / 2)
  return ' '.repeat(left) + str
}

function formatDate(dateStr) {
  const d = dateStr ? new Date(dateStr) : new Date()
  return d.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

function formatTime(dateStr) {
  const d = dateStr ? new Date(dateStr) : new Date()
  return d.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })
}

// ── Desglose de ITBIS del recibo (opción del negocio, NO fiscal) ──────────────
// Devuelve las líneas a imprimir debajo del TOTAL, o [] si no toca.
//
// Prioridad: lo que MANDA EL WEB (tax_base + itbis del payload) gana siempre — el web es la
// fuente del dinero y este bridge solo imprime. El cálculo local es el respaldo del camino
// AUTOMÁTICO (realtime), donde la plantilla recibe la fila cruda de la BD y no hay payload:
// sin él, el mismo negocio vería el desglose en un recibo y no en el otro.
//
// La fórmula es la misma de TaxBreakdown (módulo compartido) y tip.ts (web): la propina se
// resta ANTES de dividir —la propina queda FUERA de la base imponible por la DGII— y el
// envío se queda dentro (Reglamento 293-11 art. 10). Los pedidos del POS y del menú no
// llevan propina, así que en la práctica el gravable es el total.
/**
 * Código QR nativo de la impresora: `GS ( k`, modelo 2, corrección M.
 *
 * ## Es una COPIA DELIBERADA de `EscPosCommands.qr` del módulo compartido Kotlin
 * Mismos bytes, mismos defaults (tamaño 5, ecc 50 = 'M'), mismo orden de instrucciones.
 * No se usa `printer.printQR()` de node-thermal-printer a propósito: sería una SEGUNDA
 * implementación con otros parámetros, y entonces el QR de la misma factura saldría
 * distinto según se imprimiera desde TitiStaff o desde aquí. Es exactamente la clase de
 * divergencia que el módulo compartido existe para impedir, y en un documento fiscal.
 * **Si se toca allá, se toca aquí.**
 *
 * El largo de la instrucción de datos (`fn=80`) es `pL + pH*256` y cuenta los datos
 * **MÁS 3 bytes** (cn, fn, m). Olvidar el +3 deja a la impresora esperando bytes que no
 * llegan.
 *
 * La URL va en UTF-8 sin sanear: son datos del QR, no texto que la impresora dibuje con
 * su code page. Sanearla cambiaría la URL y el QR apuntaría a otro sitio.
 */
function qrGsK(data, size = 5, ecc = 50) {
  const bytes = Buffer.from(String(data), 'utf8')
  const largo = bytes.length + 3
  const pL = largo % 256
  const pH = Math.floor(largo / 256)
  return Buffer.concat([
    Buffer.from([0x1D, 0x28, 0x6B, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]),            // modelo 2
    Buffer.from([0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x43, Math.min(16, Math.max(1, size))]),
    Buffer.from([0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x45, Math.min(51, Math.max(48, ecc))]),
    Buffer.from([0x1D, 0x28, 0x6B, pL, pH, 0x31, 0x50, 0x30]),                      // datos
    bytes,
    Buffer.from([0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x51, 0x30]),                  // imprimir
  ])
}

/**
 * Pone el QR en el papel TÉRMICO. Raster por defecto, nativo como opción.
 *
 * ## Por qué NO se usa `printer.raw()` — el bug que costó la 2.1.0
 * `raw()` de node-thermal-printer **no escribe en el buffer**: hace
 * `Interface.execute(bytes)` y los manda por su cuenta (`core.js:470`). Pero la ruta
 * USB/local de este bridge imprime con `getBuffer()` + `sendRawToPrinter()`, así que el
 * QR salía por una interfaz que en esa ruta es **un fichero temporal dummy** —el que
 * existe para que node-thermal-printer no deje ficheros en el directorio de trabajo— y
 * **nunca llegaba al papel**. Todo lo demás salía perfecto porque va al buffer.
 *
 * El modo de fallo es el peor: no hay error, no hay log, el papel sale completo y sólo
 * falta el QR. Se diagnosticó en un papel real de la 2.1.0 (E320000015515, 2Connect
 * POS80 por USB) y la pista falsa que lo retrasó fue la apariencia del papel: parecía
 * HTML del driver de Windows, pero las líneas `===` y el ancho corto son la huella de
 * ESTA rama. La leyenda lo confirmó: aquí dice «escaneando el QR» y el HTML dice
 * «escaneando el código QR».
 *
 * Por eso, para bytes crudos, **se usa `append()`, que sí bufferiza** (y acepta Buffer
 * sin pasarlo por el saneo de texto). `raw()` no se usa en ninguna parte.
 *
 * ## Por qué el raster es el default
 * `GS ( k` depende de que el firmware lo implemente, y una térmica que no lo soporta se
 * come la instrucción en silencio. El raster (`GS v 0`, vía `printImageBuffer`) lo dibuja
 * la impresora como cualquier imagen y funciona en cualquier modelo. El QR es el único
 * dato del papel que el cliente no puede teclear a mano, así que aquí pesa más
 * funcionar en todas que ser idéntico al byte con TitiStaff.
 *
 * Quien quiera el nativo —más nítido y más rápido— lo enciende con `qrNativo`. Ojo: la
 * app de Android sigue mandando `GS ( k` por Bluetooth, así que si una térmica no lo
 * soporta, allá el QR también falta; eso se arregla en el módulo compartido, no aquí.
 */
// ── Logo del negocio en el recibo (2026-12-03) ──────────────────────────────
// El logo llega como DIRECCIÓN (`logo_url_recibo` del payload) y YA en blanco y negro: lo prepara
// el web en `/logo-recibo/<negocio>`, el único sitio que lo convierte, para que salga igual por
// TitiPrint, la caja Android y aquí. Solo se aceptan direcciones de ahí: el payload llega por la
// red local y este equipo no tiene por qué bajar lo que cualquiera le pida.
// Se recuerda en memoria por dirección (cambia con el logo). Si no se consigue, el recibo sale sin
// logo —como antes— y queda en el log.
const LOGO_PERMITIDO = 'https://www.titimenu.com/logo-recibo/'
const logosEnMemoria = new Map()

async function logoReciboPng(url) {
  if (!url) return null
  if (typeof url !== 'string' || !url.startsWith(LOGO_PERMITIDO)) {
    console.warn('[printer] logo ignorado: la dirección no es de titimenu.com/logo-recibo:', url)
    return null
  }
  if (logosEnMemoria.has(url)) return logosEnMemoria.get(url)
  try {
    const ctrl = new AbortController()
    const corte = setTimeout(() => ctrl.abort(), 8000)
    const r = await fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(corte))
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const png = Buffer.from(await r.arrayBuffer())
    logosEnMemoria.set(url, png)
    return png
  } catch (e) {
    console.warn('[printer] el recibo sale sin logo: no se pudo bajar', url, e.message)
    return null
  }
}

/** Dibuja el logo centrado arriba del recibo térmico, si lo hay. Sin logo no escribe nada. */
async function imprimirLogoTermico(printer, url) {
  const png = await logoReciboPng(url)
  if (!png) return
  try {
    printer.alignCenter()
    await printer.printImageBuffer(png)   // appendea al buffer, como el QR
  } catch (e) {
    console.warn('[printer] el recibo sale sin logo: no se pudo dibujar', e.message)
  }
}

/** El logo en las plantillas HTML (modo sistema), con la misma regla de dirección permitida. */
function logoHtml(url) {
  return typeof url === 'string' && url.startsWith(LOGO_PERMITIDO)
    ? `<div class="center"><img src="${escHtml(url)}" alt="" style="max-width:60%;max-height:90px;margin:0 auto 4px;display:block"></div>`
    : ''
}

async function imprimirQrTermico(printer, url, paperWidth) {
  if (store.get('qrNativo', false)) {
    // `append`, NO `raw`: ver arriba.
    printer.append(qrGsK(url))
    return 'nativo'
  }
  try {
    const QRCode = require('qrcode')
    // La URL TAL CUAL: es la que la DGII firmó. 180 px en 58 mm (384 puntos de cabeza)
    // y 220 en 80 mm (576): legible por cualquier móvil sin comerse el rollo.
    const png = await QRCode.toBuffer(url, {
      margin: 1, errorCorrectionLevel: 'M', type: 'png',
      width: paperWidth === '58mm' ? 180 : 220,
    })
    await printer.printImageBuffer(png)   // appendea al buffer
    return 'raster'
  } catch (e) {
    // Degradar a nativo antes que rendirse: puede que esta impresora sí lo soporte.
    console.warn('[printer] QR raster falló, probando el nativo:', e.message)
    try {
      printer.append(qrGsK(url))
      return 'nativo-fallback'
    } catch (e2) {
      // Sin QR se imprime igual: el código de seguridad en texto permite la consulta
      // manual en el portal. Quedarse sin papel sería peor.
      console.warn('[printer] tampoco se pudo poner el QR nativo:', e2.message)
      return 'ninguno'
    }
  }
}

/**
 * Normaliza el payload fiscal: **la representación manda si viene**.
 *
 * ## Por qué hay dos caminos y no uno
 * El web manda desde octubre de 2026 un campo `representacion` con el documento que la
 * DGII certificó, y además sigue mandando los campos planos de siempre. Un bridge viejo
 * no sabe de `representacion` y sigue funcionando; éste la prefiere, y con ella saca QR,
 * código de seguridad y fecha de firma.
 *
 * Detalle que importa: los campos planos que manda el web ya vienen **rellenados desde la
 * representación**, no recalculados. Así que incluso por el camino viejo los números son
 * los del XML (932.21, no 932.20) y el envío aparece como línea. Lo único que se pierde
 * sin la representación es el sello.
 *
 * Los importes de la representación se escriben **tal cual, en texto**: son los del
 * documento legal. Aquí NO se hace `total / 1.18` ni ninguna otra cuenta — ése era el bug.
 */
/** Escapa texto para el papel HTML. El motivo de una nota de crédito lo escribe el cajero. */
function escHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function fiscalDesdeRepresentacion(data) {
  const rep = data && data.representacion ? data.representacion : null
  if (!rep) return null
  const t = rep.totales || {}
  const conQr = !!(rep.qr_url && rep.codigo_seguridad && rep.fecha_firma)
  // ⚠️ LOS CUATRO, y tienen que ser los mismos que en `EcfRepresentation.esRechazada`
  // (Kotlin) y en `esRechazada` de `src/lib/ecfRepresentacion.ts`. Aquí faltaba `anulado`,
  // así que una factura ANULADA —que tiene XML firmado perfectamente válido— se habría
  // impreso por este canal como si valiera, mientras el nativo y el web la bloqueaban. Si
  // la lista cambia en el servidor (`ecf_representacion_impresa`), cambia en los tres.
  //
  // Es una LISTA NEGRA a propósito, no una lista blanca de estados «buenos»: el estado que
  // se ve al imprimir es casi siempre `certificado` —el paso a `aceptado` tarda minutos,
  // hasta que el worker consulta a la DGII— y una lista blanca que se olvide de uno deja
  // de imprimir facturas válidas en silencio. Eso ya pasó con E320000015506.
  const rechazada = ['rechazado', 'rechazado_esquema', 'requiere_revision', 'anulado']
    .includes(rep.estado)
  // Papel de CONTINGENCIA (factura emitida sin conexión, o con Digifact lento): el QR de la
  // URL de contingencia y la leyenda, sin código de seguridad ni fecha de firma, que todavía
  // no existen. Mismo predicado que `EcfRepresentation.esImprimibleEnContingencia`: solo si
  // NO hay QR oficial (el certificado manda siempre), hay URL de contingencia y el estado
  // sigue valiendo. La URL la arma el servidor (`ecf_url_contingencia`): aquí no se toca.
  const qrContingencia = rep.qr_contingencia ? String(rep.qr_contingencia).trim() : ''
  const contingencia = !rep.qr_url && !rechazada && !!qrContingencia
  return {
    rep,
    conQr,
    rechazada,
    contingencia,
    qrContingencia,
    titulo: rep.tipo_nombre || 'COMPROBANTE FISCAL',
    encf: rep.encf || '',
    emisorNombre: rep.emisor_nombre || rep.nombre_comercial || '',
    nombreComercial: rep.nombre_comercial || '',
    emisorRnc: rep.emisor_rnc || '',
    emisorDireccion: rep.emisor_direccion || '',
    fechaEmision: rep.fecha_emision || '',
    venceSecuencia: rep.vence_secuencia || '',
    // Nota de crédito (34): qué e-NCF modifica y por qué. La DGII exige que el papel de una
    // nota diga qué factura anula o corrige. Mismos renglones que `TicketBuilder.buildEcf` del
    // módulo compartido y que `htmlFiscal` del web. En una factura llegan vacíos y no se pintan.
    ncfModificado: rep.ncf_modificado || '',
    razonModificacion: rep.razon_modificacion || '',
    compradorNombre: rep.comprador_nombre || '',
    compradorRnc: rep.comprador_rnc || '',
    lineas: (rep.lineas || []).map(l => ({
      // '1.00' se escribe '1': el XML siempre manda dos decimales y en 32 caracteres
      // son dos tirados por línea.
      cantidad: l.cantidad && String(l.cantidad).endsWith('.00')
        ? String(l.cantidad).slice(0, -3) : (l.cantidad || ''),
      nombre: l.nombre || '',
      descuento: l.descuento || '',
      monto: l.monto || '',
    })),
    gravado: t.gravado || '',
    itbis: t.itbis || '',
    exento: t.exento || '',
    propina: t.propina || '',
    total: t.total || '',
  }
}

/**
 * Los datos LOCALES de la venta, para el papel que sale ANTES de que la DGII firme.
 *
 * Cuando el comprobante no está certificado la representación trae sólo el estado, el eNCF
 * y el nombre del tipo: sin XML no hay emisor, ni líneas, ni totales. Con eso el papel
 * salía casi vacío y el cliente se iba sin saber qué compró.
 *
 * Lo mandan el web (`payloadFiscal`) y TitiStaff (`bridgeEcfJson`) con estas mismas
 * claves. **Sin base ni ITBIS a propósito**: los calcula la DGII por línea y sólo existen
 * en el XML — salen al reimprimir. Y nunca la leyenda del recibo normal: este papel SÍ es
 * un comprobante fiscal, lo que le falta es el sello.
 */
function respaldoFiscal(data) {
  const r = data && data.respaldo ? data.respaldo : null
  if (!r) return null
  return {
    negocioNombre: r.negocio_nombre || '',
    // El comercial va DEBAJO de la razón social y sólo si difiere, igual que en la factura
    // certificada: el XML trae los dos (RazonSocialEmisor y NombreComercial) y el papel
    // provisional tiene que parecerse al definitivo.
    negocioNombreComercial: r.negocio_nombre_comercial || '',
    // Ya viene RESUELTO por el cliente (`ecf_rnc` y, si es nulo, `rnc`): es el RNC que
    // EMITE el e-CF, el que va en RNCEmisor del XML y en el QR. El bridge no lo decide.
    negocioRnc: r.negocio_rnc || '',
    negocioDireccion: r.negocio_direccion || '',
    fecha: r.fecha || '',
    items: (r.items || []).map(i => ({
      name: i.name || '',
      qty: i.qty != null ? i.qty : 1,
      subtotal: i.subtotal != null ? i.subtotal : 0,
    })),
    envio: r.envio != null && r.envio > 0 ? r.envio : null,
    descuento: r.descuento != null && r.descuento > 0 ? r.descuento : null,
    total: r.total != null ? r.total : 0,
  }
}

/** La leyenda debajo del QR de contingencia. Una sola, acordada con Digifact: la misma que
 *  `LEYENDA_CONTINGENCIA` del módulo compartido. */
const LEYENDA_CONTINGENCIA = 'Contingencia'

/**
 * El pie de un comprobante que la DGII todavía no firmó, en la TÉRMICA. Espejo de
 * `pieSinFirma` de `TicketBuilder.buildEcf` (módulo compartido): o el papel de contingencia
 * —QR de Digifact + «Contingencia», NADA más— o «Comprobante en proceso de validación».
 *
 * ## Sin QR no sale el papel de contingencia
 * Ese papel solo sirve por su QR: es lo único con lo que el cliente consulta su factura. Si
 * no se pudo poner (`imprimirQrTermico` → 'ninguno') se LANZA antes de mandar el buffer, en
 * vez de entregar un papel que dice «Contingencia» sin nada que escanear. Quien imprime lo
 * ve como fallo de impresión y reimprime el mismo número.
 */
async function pieSinFirmaTermico(printer, F, paperWidth) {
  if (F.contingencia) {
    printer.newLine()
    // La URL va tal cual llegó del servidor. `imprimirQrTermico` usa append, nunca raw().
    const comoSalio = await imprimirQrTermico(printer, F.qrContingencia, paperWidth)
    console.log(`[printer] QR de CONTINGENCIA de ${F.encf} impreso por: ${comoSalio}`)
    if (comoSalio === 'ninguno') {
      throw new Error(`No se pudo poner el QR de contingencia de ${F.encf}: el papel NO se imprimió ` +
        '(sin el QR el cliente no puede consultar su factura). Revisa la impresora y reimprime.')
    }
    printer.newLine()
    printer.bold(true)
    printer.println(LEYENDA_CONTINGENCIA)
    printer.bold(false)
    return comoSalio
  }
  printer.bold(true)
  printer.println('Comprobante en proceso')
  printer.println('de validacion ante la DGII')
  printer.bold(false)
  return null
}

function taxBreakdownLines(order, businessInfo, currency, total, W = 32) {
  let base = order.tax_base != null ? parseFloat(order.tax_base) : null
  let itbis = order.itbis != null ? parseFloat(order.itbis) : null
  // El impuesto del PAÍS del negocio lo manda el emisor (`tax_label`/`tax_rate`: «IVA» 0.16 en México, 2026-12-08).
  // Sin ellos, el ITBIS de RD de siempre: un emisor viejo y todo negocio dominicano imprimen igual que antes.
  const etiqueta = order.tax_label || 'ITBIS'
  const tasa = order.tax_rate != null && parseFloat(order.tax_rate) > 0 ? parseFloat(order.tax_rate) : 0.18
  const pct = Math.round(tasa * 100)

  if (base == null || itbis == null) {
    if (!businessInfo || !businessInfo.showTaxBreakdown || !businessInfo.itbisEnabled) return []
    const taxable = parseFloat(total || 0) - parseFloat(order.tip_amount || 0)
    if (!(taxable > 0)) return []
    base = Math.round((taxable / (1 + tasa)) * 100) / 100
    itbis = Math.round((taxable - base) * 100) / 100
  }
  if (!(itbis > 0)) return []
  return [
    // La regla seguía al ancho de 32 fijo: en un rollo de 80 mm salía a dos tercios,
    // justo debajo del TOTAL. Es la que se le escapó al barrido de anchos.
    '-'.repeat(W),
    `Incluye ${etiqueta} ${pct}%`,
    ...renglonImporte('Base imponible:', `${currency}${formatMoney(base)}`, W),
    ...renglonImporte(`${etiqueta} (${pct}%):`, `${currency}${formatMoney(itbis)}`, W),
  ]
}

// ── Saneo del texto que va a papel ───────────────────────────────────────────
// Espejo de `sanitizeForThermal` del módulo compartido (titimenu-escpos), para que el
// ticket del Electron y el de TitiPrint/Bluetooth salgan iguales.
//
// El bug: la hora salía "p.ám." / "p.?m.". El formateador de fecha en es-DO mete un espacio
// que NO es el espacio normal entre "p." y "m." — medido: U+00A0 en la JVM, U+202F en el ICU
// de Electron 28, y espacio normal en Node 24. Como es una codepage de 8 bits (acá
// PC858_EURO), U+00A0 se vuelve el byte 0xA0 —que la térmica dibuja como 'á'— y U+202F ni
// existe, así que sale '?'.
//
// Se ataca la CLASE de carácter y no un literal, porque cuál aparece depende de la versión
// de ICU del runtime: reemplazar solo U+202F se rompería en la próxima actualización.
const SPECIAL_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g
const INVISIBLES = /[\u200B-\u200D\u2060\uFEFF]/g
const AM_PM = /\b([ap])\.\s*(m)\./gi

/**
 * Pliega a ASCII: «Piñacola» → «Pinacola», «Jamón» → «Jamon».
 *
 * ## Por qué, si la impresora tiene code page
 * Porque la code page declarada y la que la impresora usa de verdad no siempre coinciden,
 * y cuando no coinciden el acento sale como `?` o como otra letra — ya pasó con la
 * factura. Plegar es feo pero es LEGIBLE y es igual en las dos rutas; un `?` en medio de
 * un nombre no es ninguna de las dos cosas.
 *
 * Es el mismo plegado que hace `plegarAAscii` del módulo compartido (titimenu-escpos), que
 * es lo que mantiene idéntico el papel del bridge y el de la app de Android. Si se toca
 * allá, se toca aquí.
 */
const PLEGADOS = { 'ñ': 'n', 'Ñ': 'N', 'ç': 'c', 'Ç': 'C', 'ü': 'u', 'Ü': 'U',
                   '¡': '!', '¿': '?', '–': '-', '—': '-', '“': '"', '”': '"', '‘': "'", '’': "'" }

function plegarAAscii(text) {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')          // fuera los diacríticos ya separados
    .replace(/[^\x00-\x7F]/g, (c) => PLEGADOS[c] !== undefined ? PLEGADOS[c] : c)
}

function sanitizeForThermal(text) {
  if (typeof text !== 'string') return text
  return plegarAAscii(text
    .replace(SPECIAL_SPACES, ' ')
    .replace(INVISIBLES, '')
    // "p. m." → "p.m.": como se escribe en RD y ahorra dos caracteres de la línea.
    .replace(AM_PM, '$1.$2.'))
}

/**
 * El RNC con el que este negocio EMITE.
 *
 * Mismo criterio que `rncQueEmite` del web: manda `ecf_rnc` si existe y si no, `rnc`. Un
 * negocio que factura electrónicamente puede tener registrado un RNC y emitir con otro, y
 * el que vale es con el que la DGII tiene firmados sus comprobantes.
 *
 * Se vio en papel: la factura fiscal decía RNC 132752155 —lo trae la representación del
 * e-CF, ya resuelto por el servidor— y el recibo de la misma venta decía 656473623, que
 * es `businesses.rnc`. Dos tickets del mismo negocio con dos RNC distintos.
 */
function rncQueEmite(businessInfo) {
  const info = businessInfo || {}
  const ecf = (info.ecfRnc || info.ecf_rnc || '').trim()
  return ecf || (info.rnc || '').trim()
}

function formatMoney(amount) {
  return parseFloat(amount || 0).toFixed(2)
}

/**
 * A dónde va esta comanda. Nunca «?».
 *
 * ## Por qué existe
 * En el papel salió **«** COMANDA COCINA - ? **»**. No era un carácter que la impresora no
 * soportara: era el dato, que no existe. La cadena de respaldos terminaba en un `'?'`
 * literal y `formatTableLabel(null)` devolvía otro, así que una venta de MOSTRADOR —que
 * por definición no tiene mesa— imprimía un interrogante donde el cocinero busca a dónde
 * mandar el plato.
 *
 * Una comanda sin destino es una comanda inútil, así que si no hay mesa se dice lo que sí
 * se sabe: el tipo de pedido y su número. El `'?'` deja de ser alcanzable.
 */
function etiquetaDestino(tableInfo, orderInfo) {
  const info = orderInfo || {}
  const mesa = tableInfo?.table_label || info.table_label ||
               tableInfo?.table_number || info.table_number || info.table_id
  if (mesa) return formatTableLabel(mesa)

  const tipo = String(info.order_type || '').toLowerCase()
  if (tipo === 'delivery') return 'DELIVERY'
  if (tipo === 'takeout') return 'PARA LLEVAR'

  const numero = info.order_number
  if (numero) return `POS #${numero}`

  const id = info.id || tableInfo?.order_id
  return id ? `ORDEN #${String(id).slice(-6).toUpperCase()}` : 'MOSTRADOR'
}

function formatTableLabel(label) {
  if (!label) return '?'
  label = String(label).trim()
  if (/^mesa\s+/i.test(label)) {
    return label.toUpperCase()
  }
  if (/^\d+$/.test(label)) {
    return `MESA ${label}`
  }
  return label.toUpperCase()
}

// ─── Real printer factory ─────────────────────────────────────────────────────

const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$/

async function createPrinter(printerName) {
  console.log('[createPrinter] printerName recibido:', JSON.stringify(printerName))

  const instantiate = (iface) => {
    const p = new ThermalPrinter({
      type: PrinterTypes.EPSON,
      interface: iface,
      characterSet: 'PC858_EURO',
      removeSpecialCharacters: true,
      lineCharacter: '-',
      breakLine: BreakLine.WORD,
      options: { timeout: 5000 }
    })
    // Saneo en la FRONTERA: se envuelven los dos métodos que reciben texto, en la única
    // fábrica de impresoras. Así ninguna de las 7 plantillas tiene que acordarse de sanear
    // —ni las que se agreguen— y da igual de dónde venga la cadena.
    const wrap = (fn) => (t, ...rest) => fn.call(p, sanitizeForThermal(t), ...rest)
    p.println = wrap(p.println)
    p.print = wrap(p.print)
    return p
  }

  if (IP_RE.test(printerName.trim())) {
    const interfaceStr = `tcp://${printerName.trim()}:9100`
    return instantiate(interfaceStr)
  }

  // Local/USB printers: use a temporary dummy file to prevent node-thermal-printer from creating files in the working directory
  const dummyInterface = path.join(os.tmpdir(), `titimenu_spool_${Date.now()}_${Math.random().toString(36).substr(2, 5)}.bin`)
  return instantiate(dummyInterface)
}

async function sendRawToPrinter(buffer, printerName, crono) {
  console.log(`[sendRawToPrinter] Enviando ${buffer.length} bytes a la impresora: ${printerName}`)
  // Bluetooth: directo al puerto serie, sin spooler — ni cola que vigilar ni que purgar.
  if (esBluetooth(printerName)) {
    if (crono) crono.etapa('cola')
    return await enviarPorBluetooth(buffer, printerName)
  }
  // Tope de la cola del sistema. Va aquí —en el punto donde el trabajo ENTRA al
  // spooler— y no en cada llamador, para que lo respeten los tres caminos por igual:
  // el realtime, el HTTP y el IPC del POS. Ver printQueue.js.
  //
  // En Windows esto lanza su PROPIO powershell.exe para consultar la cola, aparte del
  // que hace el envío. Se cronometran por separado justamente para poder repartir la
  // culpa entre los dos.
  // El tope de cola YA NO va aquí: costaba ~500 ms por ticket en Windows (su propio
  // powershell.exe) para contestar casi siempre «vacía». Ahora lo vigila `vigilarColas`
  // cada minuto, y además se comprueba justo después de un fallo. Ver printQueue.js.
  impresorasVistas.add(printerName)
  trabajosEnCurso++
  vigilarColas({
    impresoras: () => impresorasVistas,
    enCurso: () => trabajosEnCurso,
    log: logQueue,
  })
  if (crono) crono.etapa('cola')
  try {
    return await enviarAlSpooler(buffer, printerName)
  } catch (err) {
    // Un fallo SÍ es motivo para mirar la cola: puede estar atascada y ser la causa.
    // Va aquí, fuera del camino feliz, que es justo lo que se quería conseguir.
    try { await ensureQueueHealthy(printerName, logQueue) } catch {}
    throw err
  } finally {
    trabajosEnCurso--
  }
}

/** El envío crudo al spooler del sistema, por plataforma. */
async function enviarAlSpooler(buffer, printerName) {
  // Camino RÁPIDO en Windows: el host persistente, que ya tiene el C# compilado. Si por
  // lo que sea no está disponible, se cae al de siempre PARA ESTE TICKET — un ticket que
  // no sale es peor que un ticket lento, y así una regresión aquí no deja a nadie sin
  // papel.
  if (process.platform === 'win32') {
    try {
      await enviarPorHost(buffer, printerName)
      return
    } catch (err) {
      console.warn('[printer] host de impresión no disponible, usando el camino lento:', err.message)
    }
  }
  if (process.platform === 'win32') {
    return new Promise((resolve, reject) => {
      const tmp = path.join(os.tmpdir(), `titimenu_${Date.now()}.bin`)
      fs.writeFileSync(tmp, buffer)
      
      const ps = `
$printerName = "${printerName.replace(/"/g, '')}"
$filePath = "${tmp.replace(/\\/g, '\\\\')}"

Add-Type @"
using System;
using System.IO;
using System.Runtime.InteropServices;

public class RawPrinter {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public struct DOCINFOA {
        [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
    }
    [DllImport("winspool.Drv", EntryPoint="OpenPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
    public static extern bool OpenPrinter(string src, out IntPtr hPrinter, IntPtr pd);
    [DllImport("winspool.Drv", EntryPoint="ClosePrinter", SetLastError=true)]
    public static extern bool ClosePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint="StartDocPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
    public static extern bool StartDocPrinter(IntPtr hPrinter, int level, ref DOCINFOA di);
    [DllImport("winspool.Drv", EntryPoint="EndDocPrinter", SetLastError=true)]
    public static extern bool EndDocPrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint="StartPagePrinter", SetLastError=true)]
    public static extern bool StartPagePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint="EndPagePrinter", SetLastError=true)]
    public static extern bool EndPagePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint="WritePrinter", SetLastError=true)]
    public static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);

    public static bool SendBytesToPrinter(string printerName, byte[] bytes) {
        IntPtr hPrinter;
        DOCINFOA di = new DOCINFOA();
        di.pDocName = "TitiMenu Receipt";
        di.pDataType = "RAW";
        if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) return false;
        bool ok = false;
        if (StartDocPrinter(hPrinter, 1, ref di)) {
            if (StartPagePrinter(hPrinter)) {
                int written;
                ok = WritePrinter(hPrinter, bytes, bytes.Length, out written);
                EndPagePrinter(hPrinter);
            }
            EndDocPrinter(hPrinter);
        }
        ClosePrinter(hPrinter);
        return ok;
    }
}
"@

$bytes = [System.IO.File]::ReadAllBytes($filePath)
$result = [RawPrinter]::SendBytesToPrinter($printerName, $bytes)
if ($result) { Write-Output "OK" } else { throw "WritePrinter failed" }
`
      const psFile = path.join(os.tmpdir(), `titimenu_ps_${Date.now()}.ps1`)
      fs.writeFileSync(psFile, ps)
      
      const child = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile
      ])
      let stderr = ''
      child.stderr.on('data', d => stderr += d.toString())
      child.on('close', code => {
        fs.unlink(tmp, () => {})
        fs.unlink(psFile, () => {})
        if (code === 0) resolve()
        else reject(new Error('PowerShell raw print failed: ' + stderr))
      })
      child.on('error', err => {
        fs.unlink(tmp, () => {})
        fs.unlink(psFile, () => {})
        reject(err)
      })
    })
  } else {
    // macOS / Linux: CUPS raw via lp
    return new Promise((resolve, reject) => {
      const lp = spawn('lp', ['-d', printerName, '-o', 'raw'])
      lp.on('close', code => code === 0 ? resolve() : reject(new Error('lp failed ' + code)))
      lp.on('error', reject)
      lp.stdin.write(buffer)
      lp.stdin.end()
    })
  }
}

// ─── HTML Silent Printing Engine & Templates ──────────────────────────────────

function getBaseHTML(styles, bodyContent) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    ${styles}
  </style>
</head>
<body>
  ${bodyContent}
</body>
</html>`
}

function getReceiptStyles(paperWidth) {
  const is58 = paperWidth === '58mm'
  const width = is58 ? '48mm' : '72mm'
  const fontSize = is58 ? '10px' : '12px'
  const titleSize = is58 ? '13px' : '16px'
  const subTitleSize = is58 ? '11px' : '13px'

  return `
    @page { margin: 0; size: auto; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: ${fontSize};
      line-height: 1.4;
      color: #000;
      width: ${width};
      margin: 0 auto;
      padding: 4mm 1mm;
      box-sizing: border-box;
      background: #fff;
    }
    .center { text-align: center; }
    .right { text-align: right; }
    .bold { font-weight: bold; }
    .text-large { font-size: ${titleSize}; font-weight: bold; }
    .text-medium { font-size: ${subTitleSize}; font-weight: bold; }
    
    .divider {
      border-top: 1px dashed #000;
      margin: 6px 0;
    }
    .divider-double {
      border-top: 3px double #000;
      margin: 6px 0;
    }
    
    .header { margin-bottom: 8px; }
    .business-name { font-size: ${titleSize}; font-weight: bold; text-transform: uppercase; margin-bottom: 2px; }
    .business-details { color: #333; font-size: 0.95em; margin-bottom: 1px; }
    
    table { width: 100%; border-collapse: collapse; }
    .items-table th { border-bottom: 1px solid #000; padding: 3px 0; text-align: left; font-weight: bold; }
    .items-table td { padding: 4px 0; vertical-align: top; }
    .totals-table td { padding: 2px 0; }
    
    .footer { margin-top: 12px; font-size: 0.9em; color: #333; }
    .tag { display: inline-block; border: 1px solid #000; padding: 2px 6px; font-weight: bold; margin: 4px 0; border-radius: 3px; }
    .notes { font-style: italic; color: #555; font-size: 0.95em; margin-left: 8px; margin-top: 1px; }
    .comanda-section-header {
      background: #f0f0f0;
      text-align: center;
      font-weight: bold;
      padding: 3px 0;
      margin: 8px 0 4px;
      text-transform: uppercase;
      border-radius: 2px;
      border: 1px solid #ccc;
      font-size: 0.95em;
    }
    .delivery-box {
      border: 1px solid #000;
      padding: 6px;
      margin-top: 8px;
      border-radius: 4px;
      font-size: 0.95em;
    }
    .delivery-box div { margin-bottom: 2px; }
  `
}

async function printHTML(htmlContent, printerName) {
  if (isTestMode(printerName)) {
    const separator = '\n' + '='.repeat(40) + '\n'
    const timestamp = `[${new Date().toLocaleString('es-DO')}] [MODO SISTEMA HTML]`
    fs.appendFileSync(TEST_FILE_HTML, separator + timestamp + '\n' + htmlContent + '\n')
    
    const cleanText = htmlContent
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]*>/g, '\n')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
    writeTestOutput(['--- SIMULACIÓN MODO SISTEMA ---', ...cleanText])
    return
  }

  // El otro punto de entrada al spooler (modo "sistema"/driver). Va DESPUÉS del modo
  // test, que no toca ninguna cola real.
  await ensureQueueHealthy(printerName, logQueue)

  return new Promise((resolve, reject) => {
    const printWindow = new BrowserWindow({
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true
      }
    })

    printWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(htmlContent))

    printWindow.webContents.on('did-finish-load', () => {
      const printDelay = process.platform === 'win32' ? 2000 : 800
      console.log(`[printer] HTML loaded. Waiting ${printDelay}ms before printing...`)
      
      setTimeout(() => {
        const device = printerName === TEST_PRINTER_NAME ? '' : printerName
        console.log(`[printer] Sending HTML to printer: ${device}`)
        
        printWindow.webContents.print({
          silent: true,
          printBackground: true,
          deviceName: device,
          margins: { marginType: 'custom', top: 0, bottom: 0, left: 0, right: 0 },
          pageSize: { width: 80000, height: 297000 } // 80mm en microns
        }, (success, errorType) => {
          console.log('[printer] Print result:', success, errorType)
          // NO cerrar la ventana hasta que el callback confirme que la impresión fue enviada
          setTimeout(() => {
            printWindow.destroy()
            if (success) {
              resolve()
            } else {
              reject(new Error(`Fallo al imprimir vía sistema: ${errorType}`))
            }
          }, 500)
        })
      }, printDelay)
    })

    printWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
      printWindow.destroy()
      reject(new Error(`Fallo al cargar plantilla: ${errorDescription}`))
    })
  })
}

function generatePOSReceiptHTML(order, businessInfo, paperWidth) {
  const info = typeof businessInfo === 'string' ? { name: businessInfo } : (businessInfo || {})
  const bizName = info.name || 'MI NEGOCIO'
  const legalName = info.legalName || ''
  const rnc = rncQueEmite(info)
  const address = info.address || ''
  const currency = info.currency || store.get('businessCurrency', 'RD$')
  
  const now = new Date()
  const dateStr = now.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })
  const items = order.items || order.order_items || []
  const total = parseFloat(order.total || order.total_amount || 0)
  const tip = parseFloat(order.tip_amount || 0)
  const hasTip = tip > 0
  const discount = parseFloat(order.discount_amount || 0)
  const hasDiscount = discount > 0
  // El envío entra al desglose: sin su línea, el TOTAL de un delivery del POS no
  // se puede verificar sumando lo impreso.
  const deliveryFee = Number(order.delivery_fee || 0)
  const hasDeliveryFee = deliveryFee > 0
  const showBreakdown = hasTip || hasDiscount || hasDeliveryFee
  const subtotal = showBreakdown
    ? parseFloat(order.subtotal || (total + discount - tip - deliveryFee))
    : 0
  const tipPct = hasTip && order.tip_pct ? parseFloat(order.tip_pct) : null
  const tipLabel = tipPct ? `Propina (${tipPct}%):` : 'Propina:'
  const discountPct = hasDiscount && order.discount_pct ? parseFloat(order.discount_pct) : null
  const discountLabel = discountPct ? `Descuento (${discountPct}%):` : 'Descuento:'
  const payMethod = translatePaymentMethod(order.payment_method)
  // Recibido / Cambio: solo en efectivo con recibido > 0 (mismo criterio que la
  // ruta térmica y que TitiPrint, que compara el método CRUDO).
  const rawMethod = (order.payment_method || '').toString().trim().toLowerCase()
  const cashGiven = Number(order.cash_given || 0)
  const changeGiven = Number(order.change_amount || 0)
  const showCashLines = rawMethod === 'cash' && cashGiven > 0
  // ── Datos del cliente (delivery/takeout hechos DESDE EL POS) ──────────────
  // El payload ya los mandaba; esta plantilla no los leía, así que un delivery
  // del POS salía sin nombre ni dirección mientras el del menú digital (que rutea
  // a printDeliveryTicket) sí los imprimía. MISMAS claves que esa plantilla.
  //
  // OJO: la dirección del cliente sale SOLO de `customer_address`. NUNCA de `address`,
  // que en el payload es la dirección del NEGOCIO (encabezado): usarla imprimiría la
  // dirección del local como si fuera la del cliente. Ese fallback existió en la
  // plantilla del delivery y se eliminó — no lo reintroduzcas en ninguna.
  const customerName = order.customer_name || order.client_name || null
  const customerPhone = order.customer_phone || order.phone || order.tel || null
  // customer_address = "dirección legible\nhttps://maps...": en papel la URL es
  // inútil, se imprime solo la parte antes del salto. Misma regla que
  // printDeliveryTicket y que TicketBuilder de TitiPrint. No se trunca: la
  // térmica envuelve la línea larga sola.
  const rawCustomerAddr = order.customer_address || order.delivery_address || ''
  const customerAddr = String(rawCustomerAddr).split('\n')[0].trim()
  const hasCustomer = !!(customerName || customerPhone || customerAddr)
  const orderNotes = (order.notes || '').toString().trim()
  // Cajero que atendió la venta. Paridad con TitiPrint, que ya lo imprime.
  const cashierName = order.cashier_name || null
  // `!= null` y NO `||`: el cero es falsy en JavaScript, así que un `order_number = 0`
  // —un número perfectamente válido— caía al fragmento hexadecimal del id y el cliente
  // recibía "POS #4b5c6d" en vez de "POS #0". Se detectó al poner a un negocio a arrancar
  // su numeración desde cero. El id sigue como respaldo para cuando de verdad no hay número.
  const posNum = order.order_number != null ? order.order_number : (order.id?.slice(-6) || '000')
  const displayLabel = order.table_label 
    ? order.table_label 
    : order.table_number 
      ? `Mesa ${order.table_number}` 
      : order.order_number != null
        ? `POS #${order.order_number}` 
        : 'POS'

  let itemsHtml = items.map(item => {
    const qty = item.quantity || item.qty || 1
    const name = item.name || item.product_name || ''
    const unitPrice = item.unit_price || item.price || 0
    const itemTotal = unitPrice * qty
    return `
      <tr>
        <td>${qty}x ${name}</td>
        <td class="right">${currency}${formatMoney(itemTotal)}</td>
      </tr>
    `
  }).join('')

  let breakdownHtml = ''
  if (showBreakdown) {
    breakdownHtml = `
      <tr>
        <td>SUBTOTAL:</td>
        <td class="right">${currency}${formatMoney(subtotal)}</td>
      </tr>
      ${hasDiscount ? `
      <tr>
        <td>${discountLabel}</td>
        <td class="right">-${currency}${formatMoney(discount)}</td>
      </tr>` : ''}
      ${hasDeliveryFee ? `
      <tr>
        <td>Envio:</td>
        <td class="right">${currency}${formatMoney(deliveryFee)}</td>
      </tr>` : ''}
      ${hasTip ? `
      <tr>
        <td>${tipLabel}</td>
        <td class="right">+${currency}${formatMoney(tip)}</td>
      </tr>` : ''}
    `
  }

  const bodyContent = `
    <div class="header center">
      ${logoHtml(order.logo_url_recibo)}
      <div class="business-name">${bizName}</div>
      ${legalName ? `<div class="business-details">${legalName}</div>` : ''}
      ${rnc ? `<div class="business-details">RNC: ${rnc}</div>` : ''}
      ${address ? `<div class="business-details">${address}</div>` : ''}
      <div class="tag">** ${displayLabel} **</div>
      <div class="business-details" style="margin-top: 4px;">${dateStr}</div>
      ${cashierName ? `<div class="business-details">Cajero/a: ${cashierName}</div>` : ''}
    </div>

    <div class="divider"></div>

    ${hasCustomer ? `
    <div>
      ${customerName ? `<div>Cliente: ${customerName}</div>` : ''}
      ${customerPhone ? `<div>Tel: ${customerPhone}</div>` : ''}
      ${customerAddr ? `<div>Dir: ${customerAddr}</div>` : ''}
    </div>
    <div class="divider"></div>` : ''}
    
    <table class="items-table">
      <thead>
        <tr>
          <th>Descripción</th>
          <th class="right">Total</th>
        </tr>
      </thead>
      <tbody>
        ${itemsHtml}
      </tbody>
    </table>
    
    <div class="divider"></div>
    
    <table class="totals-table">
      <tbody>
        ${breakdownHtml}
        <tr class="bold text-medium">
          <td>TOTAL:</td>
          <td class="right">${currency}${formatMoney(total)}</td>
        </tr>
        <tr>
          <td style="padding-top: 6px;">${lineaPago(order, payMethod)}${showCashLines ? `<br>Recibido: ${currency}${formatMoney(cashGiven)}${changeGiven > 0 ? `<br><b>Cambio: ${currency}${formatMoney(changeGiven)}</b>` : ''}` : ''}</td>
          <td></td>
        </tr>
      </tbody>
    </table>
    
    <div class="divider-double"></div>
    
    <div class="footer center">
      ¡Gracias por su visita!
      <div>Este documento no es un comprobante fiscal</div>
    </div>
  `

  return getBaseHTML(getReceiptStyles(paperWidth), bodyContent)
}

function generateTableComandaHTML(order, businessName, paperWidth, tableInfo = {}) {
  const now = new Date()
  const dateStr = now.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })
  const destino = etiquetaDestino(tableInfo, order)
  const shortId = (tableInfo?.order_id || order.id || '000000').slice(-6).toUpperCase()
  const items = order.items || order.order_items || []
  // `isDrink` es el MISMO criterio que usa main.js para elegir impresora. Antes filtraba
  // por i.bar/i.category/i.station —ninguno existe en los ítems reales— así que barItems
  // salía vacío siempre y los tragos se imprimían como comida.
  const kitchenItems = items.filter(i => !isDrink(i))
  const barItems = items.filter(isDrink)
  const allItems = kitchenItems.length === 0 && barItems.length === 0 ? items : []

  function renderItemsList(itemList) {
    return itemList.map(item => {
      const qty = item.quantity || item.qty || 1
      const name = item.name || item.product_name || ''
      const notes = item.notes || item.special_instructions || ''
      return `
        <div style="padding: 3px 0;">
          <span class="bold">${qty}x</span> ${name}
          ${notes ? `<div class="notes">* ${notes}</div>` : ''}
        </div>
      `
    }).join('')
  }

  let sectionsHtml = ''
  if (kitchenItems.length > 0) {
    sectionsHtml += `
      <div class="comanda-section-header">Cocina</div>
      <div>${renderItemsList(kitchenItems)}</div>
    `
  }
  if (barItems.length > 0) {
    sectionsHtml += `
      <div class="comanda-section-header">Bar</div>
      <div>${renderItemsList(barItems)}</div>
    `
  }
  if (allItems.length > 0) {
    sectionsHtml += `
      <div class="comanda-section-header">Items</div>
      <div>${renderItemsList(allItems)}</div>
    `
  }

  const bodyContent = `
    <div class="header center">
      <div class="text-large">** COMANDA **</div>
      <div class="tag" style="font-size: 1.15em;">${destino}</div>
      <div class="business-details" style="margin-top: 4px;">${dateStr}</div>
    </div>
    
    ${noteHtml(order.notes)}
    <div class="divider"></div>
    
    <div>
      ${sectionsHtml}
    </div>
    
    <div class="divider-double"></div>
    
    <div class="footer center bold">
      Orden #${shortId}
    </div>
  `

  return getBaseHTML(getReceiptStyles(paperWidth), bodyContent)
}

function generateDeliveryTicketHTML(order, businessInfo, paperWidth) {
  const info = typeof businessInfo === 'string' ? { name: businessInfo } : (businessInfo || {})
  const currency = info.currency || store.get('businessCurrency', 'RD$')
  // Mismo encabezado que el recibo del POS: este papel se va con la comida a casa del
  // cliente y sin él no dice de qué negocio salió.
  const bizName = info.name || 'MI NEGOCIO'
  const legalName = info.legalName || ''
  const rnc = rncQueEmite(info)
  const address = info.address || ''
  const now = new Date()
  const dateStr = now.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })
  const typeLabel = (order.order_type || 'delivery').toUpperCase()
  const customerName = order.customer_name || order.client_name || 'Cliente'
  const customerPhone = order.customer_phone || order.phone || order.tel || 'N/A'
  const items = order.items || order.order_items || []
  const subtotal = Number(order.subtotal || 0)
  const deliveryFee = Number(order.delivery_fee || 0)
  // El descuento (cupón) aplica SOLO al subtotal; el envío nunca se descuenta.
  // Antes se ignoraba → el ticket cobraba de más. TOTAL = subtotal − descuento + envío.
  const discount = Number(order.discount_amount || 0)
  const hasDiscount = discount > 0
  const discountPct = hasDiscount && order.discount_pct ? Number(order.discount_pct) : null
  const discountLabel = discountPct ? `Descuento (${discountPct}%):` : 'Descuento:'
  const total = subtotal - discount + deliveryFee

  let itemsHtml = items.map(item => {
    const qty = item.quantity || item.qty || 1
    const name = item.name || item.product_name || ''
    const unitPrice = item.unit_price || item.price || 0
    const itemTotal = unitPrice * qty
    return `
      <tr>
        <td>${qty}x ${name}</td>
        <td class="right">${currency}${formatMoney(itemTotal)}</td>
      </tr>
    `
  }).join('')

  const bodyContent = `
    <div class="header center">
      ${logoHtml(order.logo_url_recibo)}
      <div class="business-name">${bizName}</div>
      ${legalName ? `<div class="business-details">${legalName}</div>` : ''}
      ${rnc ? `<div class="business-details">RNC: ${rnc}</div>` : ''}
      ${address ? `<div class="business-details">${address}</div>` : ''}
      <div class="text-large">** ${typeLabel} **</div>
      <div class="business-details" style="margin-top: 4px;">${dateStr}</div>
    </div>
    
    <div class="divider"></div>
    
    <div style="margin-bottom: 6px;">
      <div><span class="bold">Cliente:</span> ${customerName}</div>
      <div><span class="bold">Teléfono:</span> ${customerPhone}</div>
    </div>
    
    <div class="divider"></div>
    
    <table class="items-table">
      <thead>
        <tr>
          <th>Descripción</th>
          <th class="right">Total</th>
        </tr>
      </thead>
      <tbody>
        ${itemsHtml}
      </tbody>
    </table>
    
    <div class="divider"></div>
    
    <table class="totals-table">
      <tbody>
        ${(deliveryFee > 0 || hasDiscount) ? `
        <tr>
          <td>Subtotal:</td>
          <td class="right">${currency}${formatMoney(subtotal)}</td>
        </tr>
        ${hasDiscount ? `
        <tr>
          <td>${discountLabel}</td>
          <td class="right">-${currency}${formatMoney(discount)}</td>
        </tr>` : ''}
        ${deliveryFee > 0 ? `
        <tr>
          <td>Envío:</td>
          <td class="right">${currency}${formatMoney(deliveryFee)}</td>
        </tr>` : ''}` : ''}
        <tr class="bold text-medium">
          <td>TOTAL:</td>
          <td class="right">${currency}${formatMoney(total)}</td>
        </tr>
      </tbody>
    </table>
    
    ${address ? `
      <div class="delivery-box">
        <div class="bold" style="border-bottom: 1px solid #000; padding-bottom: 2px; margin-bottom: 4px;">DIRECCIÓN DE ENVÍO:</div>
        <div>${address}</div>
      </div>
    ` : ''}
    
    <div class="divider-double"></div>
  `

  return getBaseHTML(getReceiptStyles(paperWidth), bodyContent)
}

async function generateFiscalReceiptHTML(data, paperWidth) {
  // ── CAMINO NUEVO: la representación del e-CF certificado ─────────────────
  // Mismo contenido y mismo orden que la rama térmica de `printFiscalReceipt` y que
  // `TicketBuilder.buildEcf` del módulo compartido: los tres pintan la misma
  // representación, así que el papel dice lo mismo salga por donde salga.
  const F = fiscalDesdeRepresentacion(data)
  if (F) {
    if (F.rechazada) {
      throw new Error('La DGII no aceptó este comprobante: no se puede imprimir como factura fiscal')
    }
    const cur = data.currency || store.get('businessCurrency', 'RD$')
    // El QR como <img> en base64. `qrcode` se carga aquí y no arriba: sólo lo necesita
    // este camino, y es el único del bridge que lo usa.
    let qrImg = ''
    if (F.conQr) {
      try {
        const QRCode = require('qrcode')
        // La URL TAL CUAL: es la que la DGII firmó.
        const url = await QRCode.toDataURL(F.rep.qr_url, {
          margin: 1, errorCorrectionLevel: 'M', width: 150,
        })
        qrImg = `<img src="${url}" style="width:150px;height:150px;" alt="QR DGII">`
      } catch (e) {
        // Sin QR se imprime igual: el código de seguridad en texto permite la consulta
        // manual en el portal. Quedarse sin papel sería peor.
        console.warn('[printer] no se pudo generar el QR:', e.message)
      }
    }

    // Papel de contingencia: el QR de Digifact. Sin él NO se imprime (ver `pieSinFirmaTermico`).
    let qrContImg = ''
    if (F.contingencia) {
      try {
        const QRCode = require('qrcode')
        const url = await QRCode.toDataURL(F.qrContingencia, { margin: 1, errorCorrectionLevel: 'M', width: 150 })
        qrContImg = `<img src="${url}" style="width:150px;height:150px;" alt="QR contingencia">`
      } catch (e) {
        throw new Error(`No se pudo generar el QR de contingencia de ${F.encf}: el papel NO se imprimió (${e.message})`)
      }
    }

    const R = respaldoFiscal(data)
    // Sin XML todavía: el cuerpo se arma con los datos de la venta. Ver `respaldoFiscal`.
    const soloRespaldo = F.lineas.length === 0 && !F.total && !!R
    const bodyRep = `
    <div class="header center">
      <div class="business-name">${F.emisorNombre || (R ? R.negocioNombre : '')}</div>
      ${(() => {
        const razon = F.emisorNombre || (R ? R.negocioNombre : '')
        const comercial = F.nombreComercial || (R ? R.negocioNombreComercial : '')
        return comercial && comercial !== razon
          ? `<div class="business-details">${comercial}</div>` : ''
      })()}
      ${(F.emisorRnc || (R ? R.negocioRnc : '')) ? `<div class="business-details">RNC: ${F.emisorRnc || R.negocioRnc}</div>` : ''}
      ${(F.emisorDireccion || (R ? R.negocioDireccion : '')) ? `<div class="business-details">${F.emisorDireccion || R.negocioDireccion}</div>` : ''}
      <div class="divider" style="margin: 8px 0 4px;"></div>
      <div class="bold" style="font-size: 1.1em;">${F.titulo}</div>
      <div class="tag" style="font-size: 1.15em; margin: 3px 0;">${F.encf}</div>
    </div>
    <div class="divider"></div>
    <table class="totals-table"><tbody>
      ${(F.fechaEmision || (R ? R.fecha : '')) ? `<tr><td>Fecha emisión:</td><td class="right">${F.fechaEmision || R.fecha}</td></tr>` : ''}
      ${F.venceSecuencia ? `<tr><td>Vence secuencia:</td><td class="right">${F.venceSecuencia}</td></tr>` : ''}
      ${F.ncfModificado ? `<tr><td><b>e-NCF modificado:</b></td><td class="right"><b>${escHtml(F.ncfModificado)}</b></td></tr>` : ''}
      ${F.razonModificacion ? `<tr><td>Motivo:</td><td class="right">${escHtml(F.razonModificacion)}</td></tr>` : ''}
      ${F.compradorNombre ? `<tr><td>Cliente:</td><td class="right">${F.compradorNombre}</td></tr>` : ''}
      ${F.compradorRnc ? `<tr><td>RNC/Cédula:</td><td class="right">${F.compradorRnc}</td></tr>` : ''}
    </tbody></table>
    <div class="divider"></div>
    <table class="items-table">
      <thead><tr><th>Descripción</th><th class="right">Total</th></tr></thead>
      <tbody>
        ${soloRespaldo ? R.items.map(i => `
        <tr><td>${i.qty}x ${i.name}</td><td class="right">${cur}${formatMoney(i.subtotal)}</td></tr>`).join('') : ''}
        ${F.lineas.map(l => `
        <tr>
          <td>${l.cantidad ? `${l.cantidad}x ` : ''}${l.nombre}</td>
          <td class="right">${cur}${l.monto}</td>
        </tr>` + (l.descuento ? `
        <tr><td style="padding-left:10px;">Descuento</td>
            <td class="right">-${cur}${l.descuento}</td></tr>` : '')).join('')}
      </tbody>
    </table>
    <div class="divider"></div>
    <table class="totals-table"><tbody>
      ${soloRespaldo && R.descuento ? `<tr><td>Descuento:</td><td class="right">-${cur}${formatMoney(R.descuento)}</td></tr>` : ''}
      ${soloRespaldo && R.envio ? `<tr><td>Envío:</td><td class="right">${cur}${formatMoney(R.envio)}</td></tr>` : ''}
      ${F.gravado ? `<tr><td>Base Imponible:</td><td class="right">${cur}${F.gravado}</td></tr>` : ''}
      ${F.itbis ? `<tr><td>ITBIS (18%):</td><td class="right">${cur}${F.itbis}</td></tr>` : ''}
      ${F.exento ? `<tr><td>Monto exento:</td><td class="right">${cur}${F.exento}</td></tr>` : ''}
      ${F.propina ? `<tr><td>Propina legal (10%):</td><td class="right">+${cur}${F.propina}</td></tr>` : ''}
      <tr class="bold text-medium" style="border-top: 1px solid #000;">
        <td style="padding-top: 4px;">TOTAL:</td>
        <td class="right" style="padding-top: 4px;">${soloRespaldo ? cur + formatMoney(R.total) : cur + F.total}</td>
      </tr>
    </tbody></table>
    <div class="divider-double"></div>
    <div class="footer center">
      ${F.conQr ? `
        <div class="business-details">Código de seguridad: ${F.rep.codigo_seguridad}</div>
        <div class="business-details">Fecha de firma: ${F.rep.fecha_firma}</div>
        <div style="margin:8px 0;">${qrImg}</div>
        <div class="business-details">Consulte este comprobante en la<br>DGII escaneando el código QR</div>
      ` : F.contingencia ? `
        <div style="margin:8px 0;">${qrContImg}</div>
        <div class="bold">${LEYENDA_CONTINGENCIA}</div>
      ` : `
        <div class="bold">Comprobante en proceso de<br>validación ante la DGII</div>
      `}
      <div style="margin-top:6px;">¡Gracias por su visita!</div>
    </div>
  `
    return getBaseHTML(getReceiptStyles(paperWidth), bodyRep)
  }

  // ── CAMINO VIEJO: payload sin `representacion` ───────────────────────────
  const bizName = data.business_name || 'MI NEGOCIO'
  const legalName = data.legal_name || ''
  const rnc = rncQueEmite(data)
  const address = data.address || ''
  const ncf = data.ncf || ''
  const ncfType = data.ncf_type || 'B02'
  const ncfLabel = ncfType === 'B01' ? 'Crédito Fiscal' : 'Consumidor Final'
  const items = data.items || []
  const subtotal = parseFloat(data.subtotal || 0)
  const itbis = parseFloat(data.itbis || 0)
  const total = parseFloat(data.total || 0)
  const tip = parseFloat(data.tip_amount || 0)
  const hasTip = tip > 0
  const currency = data.currency || store.get('businessCurrency', 'RD$')
  const dateStr = new Date().toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' })

  let itemsHtml = items.map(item => {
    const qty = item.qty || 1
    const name = item.name || ''
    const unitPrice = item.price || 0
    const itemTotal = item.subtotal || (unitPrice * qty)
    return `
      <tr>
        <td>${qty}x ${name}</td>
        <td class="right">${currency}${formatMoney(itemTotal)}</td>
      </tr>
    `
  }).join('')

  const bodyContent = `
    <div class="header center">
      <div class="business-name">${bizName}</div>
      ${legalName ? `<div class="business-details">${legalName}</div>` : ''}
      <div class="business-details">RNC: ${rnc}</div>
      ${address ? `<div class="business-details">${address}</div>` : ''}
      
      <div class="divider" style="margin: 8px 0 4px;"></div>
      <div class="bold" style="font-size: 1.1em; text-transform: uppercase;">Comprobante Fiscal</div>
      <div class="tag" style="font-size: 1.15em; margin: 3px 0;">${ncf}</div>
      <div class="business-details bold">${ncfLabel}</div>
      <div class="business-details" style="margin-top: 3px;">Fecha: ${dateStr}</div>
    </div>
    
    <div class="divider"></div>
    
    <table class="items-table">
      <thead>
        <tr>
          <th>Descripción</th>
          <th class="right">Total</th>
        </tr>
      </thead>
      <tbody>
        ${itemsHtml}
      </tbody>
    </table>
    
    <div class="divider"></div>
    
    <table class="totals-table">
      <tbody>
        <tr>
          <td>Base Imponible:</td>
          <td class="right">${currency}${formatMoney(subtotal)}</td>
        </tr>
        <tr>
          <td>ITBIS (18%):</td>
          <td class="right">+${currency}${formatMoney(itbis)}</td>
        </tr>
        ${hasTip ? `
        <tr>
          <td>Propina:</td>
          <td class="right">+${currency}${formatMoney(tip)}</td>
        </tr>` : ''}
        <tr class="bold text-medium" style="border-top: 1px solid #000;">
          <td style="padding-top: 4px;">TOTAL:</td>
          <td class="right" style="padding-top: 4px;">${currency}${formatMoney(total)}</td>
        </tr>
      </tbody>
    </table>
    
    ${data.client_name ? `
      <div class="delivery-box" style="margin-top: 10px;">
        <div><span class="bold">Cliente:</span> ${data.client_name}</div>
        ${data.client_rnc ? `<div><span class="bold">RNC:</span> ${data.client_rnc}</div>` : ''}
      </div>
    ` : ''}
    
    <div class="divider-double"></div>
    
    <div class="footer center">
      ¡Gracias por su visita!
    </div>
  `

  return getBaseHTML(getReceiptStyles(paperWidth), bodyContent)
}

function generateTestReceiptHTML(businessName, paperWidth) {
  const dateStr = new Date().toLocaleString('es-DO')
  const bodyContent = `
    <div class="header center">
      <div class="text-large">TitiMenu</div>
      <div class="business-name" style="margin-top: 4px;">${businessName || 'Mi Negocio'}</div>
      <div class="tag">PÁGINA DE PRUEBA</div>
      <div class="business-details" style="margin-top: 6px;">${dateStr}</div>
    </div>
    
    <div class="divider"></div>
    <div class="center" style="padding: 10px 0;">
      <span class="bold">¡Impresora configurada OK!</span><br>
      El modo de impresión por sistema (HTML) funciona correctamente en tu impresora.
    </div>
    <div class="divider-double"></div>
  `
  return getBaseHTML(getReceiptStyles(paperWidth), bodyContent)
}

// ─── POS Receipt ──────────────────────────────────────────────────────────────

async function printPOSReceipt(order, printerName, businessInfo) {
  const cur = businessInfo?.currency || order?.currency || store.get('businessCurrency', 'RD$')
  console.log('[printer] Using currency:', cur)

  const printMode = store.get('printMode', 'thermal')
  const paperWidth = store.get('paperWidth', '80mm')
  const crono = cronometro('pos', order.order_number ? `#${order.order_number}` : '')
  crono.origen(order.created_at)

  if (modoSistema(printMode, printerName)) {
    const html = generatePOSReceiptHTML(order, businessInfo, paperWidth)
    await printHTML(html, printerName)
    return
  }

  const info = typeof businessInfo === 'string' ? { name: businessInfo } : (businessInfo || {})
  const bizName = info.name || 'MI NEGOCIO'
  const legalName = info.legalName || ''
  const rnc = rncQueEmite(info)
  const address = info.address || ''
  const currency = cur

  const { W, LINE, DASH } = anchoTermicoDeLaConfig()
  const now = new Date()
  const dateStr = now.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' }) + '  ' + now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })
  const items = order.items || order.order_items || []
  const total = parseFloat(order.total || order.total_amount || 0)
  const tip = parseFloat(order.tip_amount || 0)
  const hasTip = tip > 0
  const discount = parseFloat(order.discount_amount || 0)
  const hasDiscount = discount > 0
  // El envío entra al desglose: sin su línea, el TOTAL de un delivery del POS no
  // se puede verificar sumando lo impreso. Declarado ANTES de showBreakdown.
  const deliveryFee = Number(order.delivery_fee || 0)
  const hasDeliveryFee = deliveryFee > 0
  const showBreakdown = hasTip || hasDiscount || hasDeliveryFee
  const subtotal = showBreakdown
    ? parseFloat(order.subtotal || (total + discount - tip - deliveryFee))
    : 0
  const tipPct = hasTip && order.tip_pct ? parseFloat(order.tip_pct) : null
  const tipLabel = tipPct ? `Propina (${tipPct}%):` : 'Propina:'
  const discountPct = hasDiscount && order.discount_pct ? parseFloat(order.discount_pct) : null
  const discountLabel = discountPct ? `Descuento (${discountPct}%):` : 'Descuento:'
  // ── Datos del cliente (delivery/takeout hechos DESDE EL POS) ──────────────
  // El payload ya los mandaba; esta plantilla no los leía, así que un delivery del
  // POS salía sin nombre ni dirección mientras el del menú digital (que rutea a
  // printDeliveryTicket) sí los imprimía. MISMAS claves que esa plantilla.
  //
  // OJO: la dirección del cliente sale SOLO de `customer_address`. NUNCA de `address`,
  // que en el payload es la dirección del NEGOCIO (encabezado): usarla imprimiría la
  // dirección del local como si fuera la del cliente. Ese fallback existió en la
  // plantilla del delivery y se eliminó — no lo reintroduzcas en ninguna.
  const customerName = order.customer_name || order.client_name || null
  const customerPhone = order.customer_phone || order.phone || order.tel || null
  // customer_address = "dirección legible\nhttps://maps...": en papel la URL es
  // inútil, se imprime solo la parte antes del salto. Misma regla que
  // printDeliveryTicket y que TicketBuilder de TitiPrint. No se trunca: la térmica
  // envuelve la línea larga sola.
  const rawCustomerAddr = order.customer_address || order.delivery_address || ''
  const customerAddr = String(rawCustomerAddr).split('\n')[0].trim()
  const hasCustomer = !!(customerName || customerPhone || customerAddr)
  const orderNotes = (order.notes || '').toString().trim()
  // Cajero que atendió la venta. Paridad con TitiPrint, que ya lo imprime.
  const cashierName = order.cashier_name || null
  const payMethod = translatePaymentMethod(order.payment_method)
  // Recibido / Cambio: SOLO en efectivo con recibido > 0, igual que TitiPrint (que
  // compara el método CRUDO, no el traducido). En tarjeta no aplica; en mixto tampoco
  // se imprimen, para no divergir del otro bridge.
  const rawMethod = (order.payment_method || '').toString().trim().toLowerCase()
  const cashGiven = Number(order.cash_given || 0)
  const changeGiven = Number(order.change_amount || 0)
  const showCashLines = rawMethod === 'cash' && cashGiven > 0
  // `!= null` y NO `||`: el cero es falsy en JavaScript, así que un `order_number = 0`
  // —un número perfectamente válido— caía al fragmento hexadecimal del id y el cliente
  // recibía "POS #4b5c6d" en vez de "POS #0". Se detectó al poner a un negocio a arrancar
  // su numeración desde cero. El id sigue como respaldo para cuando de verdad no hay número.
  const posNum = order.order_number != null ? order.order_number : (order.id?.slice(-6) || '000')
  // Distintivo del encabezado. Con `table_label` (camino HTTP: el web lo manda ya
  // armado) se usa tal cual; el camino AUTOMÁTICO (realtime de pos_orders) NO tiene
  // esa columna, así que el label se arma aquí desde order_type + customer_name —
  // si no, un delivery del POS salía como "POS #78" y el ticket no se distinguía de
  // una venta de mostrador. ASCII y en mayúsculas, igual que TitiPrint y el web:
  // las ESC/POS imprimen los emojis como "??".
  const typeLabel = (() => {
    const t = (order.order_type || '').toLowerCase()
    if (t !== 'delivery' && t !== 'takeout') return null
    const who = order.customer_name ? ` - ${order.customer_name}` : ''
    return `${t.toUpperCase()}${who}`
  })()
  const displayLabel = order.table_label
    ? order.table_label
    : typeLabel
      ? typeLabel
      : order.table_number
        ? `Mesa ${order.table_number}`
        : order.order_number != null
          ? `POS #${order.order_number}`
          : 'POS'

  const lines = [
    LINE,
    center(bizName, W),
    ...(legalName ? [center(legalName, W)] : []),
    ...(rnc ? [center(`RNC: ${rnc}`, W)] : []),
    ...(address ? [center(address, W)] : []),
    center(`** ${displayLabel} **`, W),
    center(dateStr, W),
    ...(cashierName ? [center(`Cajero/a: ${cashierName}`, W)] : []),
    LINE,
    // Bloque del cliente: SOLO si vino en el payload. Una venta de mostrador
    // (sin customer_*) imprime exactamente igual que antes.
    ...(hasCustomer ? [
      ...(customerName ? [`Cliente: ${customerName}`] : []),
      ...(customerPhone ? [`Tel: ${customerPhone}`] : []),
      ...(customerAddr ? [`Dir: ${customerAddr}`] : []),
      DASH,
    ] : []),
    ...items.flatMap(item => {
      const left = `${item.quantity || item.qty || 1}x ${item.name || item.product_name || ''}`
      const right = `${currency}${formatMoney((item.unit_price || item.price || 0) * (item.quantity || item.qty || 1))}`
      return renglonImporte(left, right, W)
    }),
    DASH,
    ...(showBreakdown ? [
      ...renglonImporte('SUBTOTAL:', `${currency}${formatMoney(subtotal)}`, W),
      ...(hasDiscount ? renglonImporte(discountLabel, `-${currency}${formatMoney(discount)}`, W) : []),
      ...(hasDeliveryFee ? renglonImporte('Envio:', `${currency}${formatMoney(deliveryFee)}`, W) : []),
      ...(hasTip ? renglonImporte(tipLabel, `+${currency}${formatMoney(tip)}`, W) : []),
    ] : []),
    ...renglonImporte('TOTAL:', `${currency}${formatMoney(total)}`, W),
    ...taxBreakdownLines(order, businessInfo, currency, total, W),
    lineaPago(order, payMethod),
    ...(showCashLines ? renglonImporte('Recibido:', `${currency}${formatMoney(cashGiven)}`, W) : []),
    ...(showCashLines && changeGiven > 0 ? renglonImporte('Cambio:', `${currency}${formatMoney(changeGiven)}`, W) : []),
    ...(orderNotes ? [`Nota: ${orderNotes}`] : []),
    LINE,
    center('¡Gracias por su visita!', W),
    // No es un comprobante fiscal: el que lo es lleva eNCF y lo imprime
    // printFiscalReceipt, donde esta línea NO debe aparecer.
    center('Este documento no es un', W),
    center('comprobante fiscal', W),
    LINE,
    '[CORTE]'
  ]

  if (isTestMode(printerName)) {
    writeTestOutput(lines)
    return
  }

  const isTCP = printerName && (IP_RE.test(printerName.trim()) || printerName.trim().startsWith('tcp://'))
  crono.etapa('plantilla')
  const printer = await createPrinter(printerName)
  if (isTCP) {
    const connected = await printer.isPrinterConnected()
    console.log('[printer] Connected:', connected, 'Printer:', printerName)
    if (!connected) {
      throw new Error(`Impresora no encontrada: ${printerName}`)
    }
  }

  await imprimirLogoTermico(printer, order.logo_url_recibo)
  printer.alignCenter()
  printer.println(LINE)
  printer.println(bizName)
  if (legalName) printer.println(legalName)
  if (rnc) printer.println(`RNC: ${rnc}`)
  if (address) printer.println(address)
  printer.println(`** ${displayLabel} **`)
  printer.println(dateStr)
  if (cashierName) printer.println(`Cajero/a: ${cashierName}`)
  printer.println(LINE)
  printer.alignLeft()
  // Bloque del cliente: SOLO si vino en el payload (cero regresión en mostrador).
  if (hasCustomer) {
    if (customerName) printer.println(`Cliente: ${customerName}`)
    if (customerPhone) printer.println(`Tel: ${customerPhone}`)
    if (customerAddr) printer.println(`Dir: ${customerAddr}`)
    printer.println(DASH)
  }
  items.forEach(item => {
    const left = `${item.quantity || item.qty || 1}x ${item.name || item.product_name || ''}`
    const right = `${currency}${formatMoney((item.unit_price || item.price || 0) * (item.quantity || item.qty || 1))}`
    renglonImporte(left, right, W).forEach(l => printer.println(l))
  })
  printer.println(DASH)
  if (showBreakdown) {
    renglonImporte('SUBTOTAL:', `${currency}${formatMoney(subtotal)}`, W).forEach(l => printer.println(l))
    if (hasDiscount) renglonImporte(discountLabel, `-${currency}${formatMoney(discount)}`, W).forEach(l => printer.println(l))
    if (hasDeliveryFee) renglonImporte('Envio:', `${currency}${formatMoney(deliveryFee)}`, W).forEach(l => printer.println(l))
    if (hasTip) renglonImporte(tipLabel, `+${currency}${formatMoney(tip)}`, W).forEach(l => printer.println(l))
  }
  renglonImporte('TOTAL:', `${currency}${formatMoney(total)}`, W).forEach(l => printer.println(l))
  taxBreakdownLines(order, businessInfo, currency, total, W).forEach(l => printer.println(l))
  printer.println(lineaPago(order, payMethod))
  if (showCashLines) {
    renglonImporte('Recibido:', `${currency}${formatMoney(cashGiven)}`, W).forEach(l => printer.println(l))
    if (changeGiven > 0) {
      printer.bold(true)
      renglonImporte('Cambio:', `${currency}${formatMoney(changeGiven)}`, W).forEach(l => printer.println(l))
      printer.bold(false)
    }
  }
  if (orderNotes) printer.println(`Nota: ${orderNotes}`)
  printer.println(LINE)
  printer.alignCenter()
  printer.println('¡Gracias por su visita!')
      printer.println('Este documento no es un')
      printer.println('comprobante fiscal')
  printer.println(LINE)
  printer.cut()
  if (isTCP) {
    crono.etapa('buffer')
    try {
      await printer.execute()
    } finally {
      crono.etapa('red')
      crono.fin(`canal=red(${printerName}) intentos=1`)
    }
  } else {
    const buf = printer.getBuffer()
    crono.etapa('buffer')
    try {
      await sendRawToPrinter(buf, printerName, crono)
    } finally {
      crono.etapa('spooler')
      crono.fin(`canal=local/usb intentos=1`)
    }
    printer.clear()
  }
}

// ─── Table Comanda ────────────────────────────────────────────────────────────

/**
 * ¿Este renglón va al BAR? **Único criterio de estación en todo el bridge.**
 *
 * La misma pregunta se contestaba en tres sitios con tres vocabularios distintos, y solo
 * uno coincidía con los datos: `main.js` usaba `product_type === 'drink'` (correcto),
 * `printTableComanda` filtraba por `i.bar || i.category === 'bar' || i.station === 'bar'`
 * —tres campos que NO existen en los ítems— y el difunto `/print-comanda` comparaba contra
 * `'bar'`, un valor que nunca se escribe. Resultado en producción: cinco tragos (Santo
 * Libre, Cuba Libre, Tom Collins, jugo y cerveza) impresos bajo "--- COCINA ---" en el
 * mismo ticket que las hamburguesas, y la sección "--- BAR ---" que no podía aparecer
 * jamás. Verificado contra la BD: `product_type` solo toma 'food' (1110) y 'drink' (303).
 *
 * El `?? 'food'` importa: un producto en "auto" se guarda como NULL y el web lo colapsa a
 * comida en todos sus consumidores (`station/page.tsx`, `orders`, `delivery`). Aquí se hace
 * igual — si el papel y la pantalla clasificaran distinto, el cocinero y el mesero verían
 * cosas diferentes del mismo pedido.
 */
function isDrink(item) {
  return (item?.product_type ?? 'food') === 'drink'
}

/**
 * Los platos de una COMANDA, en un solo lugar para las tres (mesa, cocina, bar).
 *
 * Estilo Toast/Square: el cocinero lee este papel de lejos, colgado y con las manos
 * ocupadas — no es un recibo que alguien se acerca a revisar. Cantidad y nombre a DOBLE
 * ALTURA en la misma línea, las notas en tamaño normal e indentadas debajo, y una línea en
 * blanco entre platos para que dos pedidos no se lean como uno.
 *
 * `setTextSize(0, 1)`: ancho normal, alto doble. **El ancho NO se toca a propósito** — con
 * (1,1) la línea pasaría de 32 a 16 caracteres y "2x Sancocho de res" se partiría en dos.
 * Se vuelve a (0,0) antes de las notas: la impresora es un modo, no un estilo por línea, y
 * si no se restaura todo lo que sigue —incluido el pie— sale gigante.
 *
 * Hoy los modificadores viajan DENTRO de `notes`: no existe campo `modifiers` en el
 * contrato de ninguno de los dos bridges. Si algún día se agrega, se dibuja aquí y las tres
 * comandas lo heredan.
 */
/**
 * La NOTA DEL PEDIDO en una comanda ("sin cebolla", "bien cocido").
 *
 * Es la nota que escribe el cliente en el menú público (`orders.notes`, y `p_notes` en
 * `place_table_order`) y NINGUNA comanda la imprimía — ese era el "las notas no salen" que
 * reportó Sandy. Las comandas leían `item.notes`/`item.special_instructions`, campos que el
 * web no escribe nunca: **las notas POR ÍTEM no existen en el modelo de datos**, así que ahí
 * no había nada que arreglar (sería una feature nueva, no un bug).
 *
 * Va ARRIBA, antes de los platos, no al final: el cocinero lee de arriba abajo y empieza a
 * preparar mientras lee. Una nota después de los renglones se descubre con la comida ya
 * hecha, que es justo cuando ya no sirve de nada.
 *
 * En la rama separada (cocina y bar en impresoras distintas) sale en las DOS comandas: la
 * nota es del pedido completo, no de una estación, y el barman también puede necesitarla.
 */
// La misma nota, para el camino de impresora de SISTEMA (HTML).
function noteHtml(notes) {
  const text = (notes || '').toString().trim()
  if (!text) return ''
  return `<div class="divider"></div><div class="center" style="font-weight:700">*** NOTA DEL PEDIDO ***</div><div>${text}</div>`
}

// La misma nota, para los volcados de TEST_MODE (texto plano, sin ESC/POS).
function noteLines(notes) {
  const text = (notes || '').toString().trim()
  return text ? ['*** NOTA DEL PEDIDO ***', text, ''] : []
}

function printComandaNote(printer, notes) {
  const text = (notes || '').toString().trim()
  if (!text) return
  printer.alignCenter()
  printer.bold(true)
  printer.println('*** NOTA DEL PEDIDO ***')
  printer.bold(false)
  printer.alignLeft()
  printer.println(text)          // la térmica envuelve sola; no se trunca
  printer.println('')
}

function printComandaItems(printer, items) {
  items.forEach((item, idx) => {
    if (idx > 0) printer.println('')
    printer.setTextSize(0, 1)
    printer.println(`${item.quantity || item.qty || 1}x ${item.name || item.product_name || ''}`)
    printer.setTextSize(0, 0)
    const notes = item.notes || item.special_instructions
    if (notes) printer.println(`   * ${notes}`)
  })
}

async function printTableComanda(order, printerName, businessInfo, tableInfo = {}) {
  const currency = businessInfo?.currency || store.get('businessCurrency', 'RD$')
  console.log('[printer] Using currency:', currency)

  const printMode = store.get('printMode', 'thermal')
  const paperWidth = store.get('paperWidth', '80mm')
  const crono = cronometro('comanda-mesa', '')
  crono.origen(order && order.created_at)

  if (modoSistema(printMode, printerName)) {
    const html = generateTableComandaHTML(order, businessInfo, paperWidth, tableInfo)
    await printHTML(html, printerName)
    return
  }

  const { W, LINE } = anchoTermicoDeLaConfig()
  const now = new Date()
  const dateStr = now.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' }) + '  ' + now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })
  const destino = etiquetaDestino(tableInfo, order)
  const shortId = (tableInfo?.order_id || order.id || '000000').slice(-6).toUpperCase()
  const items = order.items || order.order_items || []
  // `isDrink` es el MISMO criterio que usa main.js para elegir impresora. Antes filtraba
  // por i.bar/i.category/i.station —ninguno existe en los ítems reales— así que barItems
  // salía vacío siempre y los tragos se imprimían como comida.
  const kitchenItems = items.filter(i => !isDrink(i))
  const barItems = items.filter(isDrink)
  const allItems = kitchenItems.length === 0 && barItems.length === 0 ? items : []

  if (isTestMode(printerName)) {
    const lines = [
      LINE,
      center(`** COMANDA - ${destino} **`),
      center(dateStr),
      LINE,
      ...(noteLines(order.notes)),
      ...(kitchenItems.length > 0 ? ['--- COCINA ---', ...kitchenItems.map(i => `${i.quantity || i.qty || 1}x ${i.name || i.product_name || ''}`)] : []),
      ...(barItems.length > 0 ? ['--- BAR ---', ...barItems.map(i => `${i.quantity || i.qty || 1}x ${i.name || i.product_name || ''}`)] : []),
      ...(allItems.length > 0 ? ['--- ITEMS ---', ...allItems.map(i => `${i.quantity || i.qty || 1}x ${i.name || i.product_name || ''}`)] : []),
      LINE,
      center(`Orden #${shortId}`),
      LINE,
      '[CORTE]'
    ]
    writeTestOutput(lines)
    return
  }

  const isTCP = printerName && (IP_RE.test(printerName.trim()) || printerName.trim().startsWith('tcp://'))
  crono.etapa('plantilla')
  const printer = await createPrinter(printerName)
  if (isTCP) {
    const connected = await printer.isPrinterConnected()
    console.log('[printer] Connected:', connected, 'Printer:', printerName)
    if (!connected) {
      throw new Error(`Impresora no encontrada: ${printerName}`)
    }
  }

  printer.alignCenter()
  printer.println(LINE)
  printer.bold(true)
  printer.println(`** COMANDA - ${destino} **`)
  printer.bold(false)
  printer.println(dateStr)
  printer.println(LINE)
  printer.alignLeft()

  printComandaNote(printer, order.notes)

  if (kitchenItems.length > 0) {
    printer.alignCenter(); printer.println('--- COCINA ---'); printer.alignLeft()
    printComandaItems(printer, kitchenItems)
  }
  if (barItems.length > 0) {
    printer.alignCenter(); printer.println('--- BAR ---'); printer.alignLeft()
    printComandaItems(printer, barItems)
  }
  if (allItems.length > 0) {
    printer.alignCenter(); printer.println('--- ITEMS ---'); printer.alignLeft()
    printComandaItems(printer, allItems)
  }

  printer.alignCenter()
  printer.println(LINE)
  printer.println(`Orden #${shortId}`)
  printer.println(LINE)
  printer.cut()
  if (isTCP) {
    crono.etapa('buffer')
    try {
      await printer.execute()
    } finally {
      crono.etapa('red')
      crono.fin(`canal=red(${printerName}) intentos=1`)
    }
  } else {
    const buf = printer.getBuffer()
    crono.etapa('buffer')
    try {
      await sendRawToPrinter(buf, printerName, crono)
    } finally {
      crono.etapa('spooler')
      crono.fin(`canal=local/usb intentos=1`)
    }
    printer.clear()
  }
}

// ─── Delivery / Takeout Ticket ────────────────────────────────────────────────

async function printDeliveryTicket(order, printerName, businessInfo) {
  const cur = businessInfo?.currency || order?.currency || store.get('businessCurrency', 'RD$')
  console.log('[printer] Using currency:', cur)

  const printMode = store.get('printMode', 'thermal')
  const paperWidth = store.get('paperWidth', '80mm')
  const crono = cronometro('delivery', order.order_number ? `#${order.order_number}` : '')
  crono.origen(order.created_at)

  if (modoSistema(printMode, printerName)) {
    const html = generateDeliveryTicketHTML(order, businessInfo, paperWidth)
    await printHTML(html, printerName)
    return
  }

  const info = typeof businessInfo === 'string' ? { name: businessInfo } : (businessInfo || {})
  const currency = cur
  // Mismos campos y misma precedencia que `printPOSReceipt`. Este ticket arrancaba directo
  // en "** DELIVERY **": el cliente recibía un papel sin nombre, RNC ni dirección del
  // negocio — imposible saber quién se lo mandó, y el único documento que acompaña la
  // comida a la casa del cliente. El recibo del POS sí lo dibujaba desde siempre.
  const bizName = info.name || 'MI NEGOCIO'
  const legalName = info.legalName || ''
  const rnc = rncQueEmite(info)
  const address = info.address || ''

  const { W, LINE, DASH } = anchoTermicoDeLaConfig()
  const now = new Date()
  const dateStr = now.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' }) + '  ' + now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })
  const typeLabel = (order.order_type || 'delivery').toUpperCase()
  const customerName = order.customer_name || order.client_name || 'Cliente'
  const customerPhone = order.customer_phone || order.phone || order.tel || 'N/A'
  // La dirección real vive en customer_address (la BD). Antes se leía delivery_address/
  // address → nunca coincidía → la dirección no salía en NINGÚN ticket. Fix.
  // customer_address = "dirección legible\nhttps://maps...": en papel la URL es inútil
  // (el repartidor navega desde la app), así que imprime solo la parte antes del \n.
  // Se hace aquí (plantilla) para que aplique también al camino AUTOMÁTICO. La térmica
  // envuelve la línea larga sola — no se trunca.
  const rawAddr = order.customer_address || order.delivery_address || ''
  const deliveryAddr = String(rawAddr).split('\n')[0].trim()
  const orderNotes = (order.notes || '').toString().trim()
  const items = order.items || order.order_items || []

  const subtotal = Number(order.subtotal || 0)
  const deliveryFee = Number(order.delivery_fee || 0)
  // Descuento (cupón): SOLO sobre el subtotal; el envío nunca se descuenta.
  // Antes total = subtotal + envío → cobraba el descuento de más. Fix v1.1.9.
  const discount = Number(order.discount_amount || 0)
  const hasDiscount = discount > 0
  const discountPct = hasDiscount && order.discount_pct ? Number(order.discount_pct) : null
  const discountLabel = discountPct ? `Descuento (${discountPct}%):` : 'Descuento:'
  const total = subtotal - discount + deliveryFee

  if (isTestMode(printerName)) {
    const lines = [
      LINE,
      center(bizName, W),
      ...(legalName ? [center(legalName, W)] : []),
      ...(rnc ? [center(`RNC: ${rnc}`, W)] : []),
      ...(address ? [center(address, W)] : []),
      center(`** ${typeLabel} **`),
      center(dateStr),
      LINE,
      `Cliente: ${customerName}`,
      `Tel: ${customerPhone}`,
      DASH,
      ...items.flatMap(item => {
        const left = `${item.quantity || item.qty || 1}x ${item.name || item.product_name || ''}`
        const right = `${currency}${formatMoney((item.unit_price || item.price || 0) * (item.quantity || item.qty || 1))}`
        return renglonImporte(left, right, W)
      }),
      DASH,
      ...((deliveryFee > 0 || hasDiscount) ? [
        ...renglonImporte('Subtotal:', `${currency}${formatMoney(subtotal)}`, W),
        ...(hasDiscount ? renglonImporte(discountLabel, `-${currency}${formatMoney(discount)}`, W) : []),
        ...(deliveryFee > 0 ? renglonImporte('Envio:', `${currency}${formatMoney(deliveryFee)}`, W) : []),
      ] : []),
      ...renglonImporte('TOTAL:', `${currency}${formatMoney(total)}`, W),
      ...taxBreakdownLines(order, businessInfo, currency, total, W),
      ...(deliveryAddr ? [DASH, `Dir: ${deliveryAddr}`] : []),
      ...(orderNotes ? [`Nota: ${orderNotes}`] : []),
      LINE,
      '[CORTE]'
    ]
    writeTestOutput(lines)
    return
  }

  const isTCP = printerName && (IP_RE.test(printerName.trim()) || printerName.trim().startsWith('tcp://'))
  crono.etapa('plantilla')
  const printer = await createPrinter(printerName)
  if (isTCP) {
    const connected = await printer.isPrinterConnected()
    console.log('[printer] Connected:', connected, 'Printer:', printerName)
    if (!connected) {
      throw new Error(`Impresora no encontrada: ${printerName}`)
    }
  }

  await imprimirLogoTermico(printer, order.logo_url_recibo)
  printer.alignCenter()
  printer.println(LINE)
  printer.println(bizName)
  if (legalName) printer.println(legalName)
  if (rnc) printer.println(`RNC: ${rnc}`)
  if (address) printer.println(address)
  printer.bold(true)
  printer.println(`** ${typeLabel} **`)
  printer.bold(false)
  printer.println(dateStr)
  printer.println(LINE)
  printer.alignLeft()
  printer.println(`Cliente: ${customerName}`)
  printer.println(`Tel: ${customerPhone}`)
  printer.println(DASH)
  items.forEach(item => {
    const left = `${item.quantity || item.qty || 1}x ${item.name || item.product_name || ''}`
    const right = `${currency}${formatMoney((item.unit_price || item.price || 0) * (item.quantity || item.qty || 1))}`
    renglonImporte(left, right, W).forEach(l => printer.println(l))
  })
  printer.println(DASH)
  if (deliveryFee > 0 || hasDiscount) {
    renglonImporte('Subtotal:', `${currency}${formatMoney(subtotal)}`, W).forEach(l => printer.println(l))
    if (hasDiscount) renglonImporte(discountLabel, `-${currency}${formatMoney(discount)}`, W).forEach(l => printer.println(l))
    if (deliveryFee > 0) renglonImporte('Envio:', `${currency}${formatMoney(deliveryFee)}`, W).forEach(l => printer.println(l))
  }
  renglonImporte('TOTAL:', `${currency}${formatMoney(total)}`, W).forEach(l => printer.println(l))
  taxBreakdownLines(order, businessInfo, currency, total, W).forEach(l => printer.println(l))
  if (deliveryAddr) {
    printer.println(DASH)
    printer.println(`Dir: ${deliveryAddr}`)
  }
  if (orderNotes) {
    printer.println(`Nota: ${orderNotes}`)
  }
  printer.println(LINE)
  printer.cut()
  if (isTCP) {
    crono.etapa('buffer')
    try {
      await printer.execute()
    } finally {
      crono.etapa('red')
      crono.fin(`canal=red(${printerName}) intentos=1`)
    }
  } else {
    const buf = printer.getBuffer()
    crono.etapa('buffer')
    try {
      await sendRawToPrinter(buf, printerName, crono)
    } finally {
      crono.etapa('spooler')
      crono.fin(`canal=local/usb intentos=1`)
    }
    printer.clear()
  }
}

// ─── Test page ────────────────────────────────────────────────────────────────

async function printTestPage(printerName, businessName) {
  const printMode = store.get('printMode', 'thermal')
  const paperWidth = store.get('paperWidth', '80mm')

  if (modoSistema(printMode, printerName)) {
    const html = generateTestReceiptHTML(businessName, paperWidth)
    await printHTML(html, printerName)
    return
  }

  const { W, LINE } = anchoTermicoDeLaConfig()
  // El ancho EFECTIVO, impreso. Puede no coincidir con `paperWidth`: mientras nadie haya
  // guardado la configuración, el papel sigue a 32 columnas aunque el desplegable diga
  // 80 mm (ver `anchoTermico`). Decirlo en el papel es lo único que convierte eso en algo
  // diagnosticable en vez de un misterio.
  const explicito = store.get('paperWidthExplicit', false)
  const lineaAncho = explicito
    ? `Papel: ${paperWidth} - ${W} columnas`
    : `Papel: ${W} columnas (sin configurar)`
  // Una regla graduada: si la impresora tiene MENOS columnas de las que creemos, aquí se
  // ve —la regla se parte o se corta— y además se puede contar a ojo dónde acaba. Es el
  // único modo de saber el ancho real del cabezal sin adivinarlo.
  const regla = Array.from({ length: W }, (_, i) => {
    const col = i + 1
    return col % 10 === 0 ? String((col / 10) % 10) : (col % 5 === 0 ? '+' : '.')
  }).join('')
  const lines = [
    LINE,
    center('TitiMenu', W),
    center(businessName || 'Mi Negocio', W),
    LINE,
    center('Impresora configurada OK!', W),
    center(lineaAncho, W),
    ...(explicito ? [] : [center('Guarda la configuracion', W), center('para usar el ancho real', W)]),
    regla,
    `|${'-'.repeat(Math.max(0, W - 2))}|`,
    center(new Date().toLocaleString('es-DO'), W),
    LINE,
    '[CORTE]'
  ]

  if (isTestMode(printerName)) {
    writeTestOutput(lines)
    return
  }

  const isTCP = printerName && (IP_RE.test(printerName.trim()) || printerName.trim().startsWith('tcp://'))
  const printer = await createPrinter(printerName)
  if (isTCP) {
    const connected = await printer.isPrinterConnected()
    console.log('[printer] Connected:', connected, 'Printer:', printerName)
    if (!connected) {
      throw new Error(`Impresora no encontrada: ${printerName}`)
    }
  }
  printer.alignCenter()
  printer.println(LINE)
  printer.bold(true)
  printer.println('TitiMenu')
  printer.bold(false)
  printer.println(businessName || 'Mi Negocio')
  printer.println(LINE)
  printer.println('Impresora configurada OK!')
  // El ancho EFECTIVO, impreso: es lo que hace diagnosticable que un equipo siga a 32
  // columnas porque nadie ha guardado la configuración todavía.
  printer.println(lineaAncho)
  if (!explicito) {
    printer.println('Guarda la configuracion')
    printer.println('para usar el ancho real')
  }
  // La regla va a la IZQUIERDA: centrada no serviría para medir desde el borde.
  printer.alignLeft()
  printer.println(regla)
  printer.println(`|${'-'.repeat(Math.max(0, W - 2))}|`)
  printer.alignCenter()
  printer.println(new Date().toLocaleString('es-DO'))
  printer.println(LINE)
  printer.cut()
  if (isTCP) {
    await printer.execute()
  } else {
    const buf = printer.getBuffer()
    await sendRawToPrinter(buf, printerName)
    printer.clear()
  }
}

// ─── Fiscal Receipt ──────────────────────────────────────────────────────────

async function printFiscalReceipt(data, printerName) {
  const cur = data?.currency || store.get('businessCurrency', 'RD$')
  console.log('[printer] Using currency:', cur)

  const printMode = store.get('printMode', 'thermal')
  const paperWidth = store.get('paperWidth', '80mm')
  const crono = cronometro('fiscal', data.ncf || '')
  crono.origen(data.created_at)

  if (modoSistema(printMode, printerName)) {
    const html = await generateFiscalReceiptHTML(data, paperWidth)
    await printHTML(html, printerName)
    return
  }

  const { W, LINE, DASH } = anchoTermicoDeLaConfig()

  const bizName = data.business_name || 'MI NEGOCIO'
  const legalName = data.legal_name || ''
  const rnc = rncQueEmite(data)
  const address = data.address || ''
  const ncf = data.ncf || ''
  const ncfType = data.ncf_type || 'B02'
  const ncfLabel = ncfType === 'B01' ? 'Crédito Fiscal' : 'Consumidor Final'
  const items = data.items || []
  const subtotal = parseFloat(data.subtotal || 0)
  const itbis = parseFloat(data.itbis || 0)
  const total = parseFloat(data.total || 0)
  const tip = parseFloat(data.tip_amount || 0)
  const hasTip = tip > 0
  const currency = cur
  const dateStr = new Date().toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' })

  const lines = [
    LINE,
    center(bizName, W),
    ...(legalName ? [center(legalName, W)] : []),
    center(`RNC: ${rnc}`, W),
    ...(address ? [center(address, W)] : []),
    LINE,
    center('COMPROBANTE FISCAL', W),
    center(ncf, W),
    center(ncfLabel, W),
    `Fecha: ${dateStr}`,
    LINE,
    ...items.flatMap(item => {
      const left = `${item.qty || 1}x ${item.name || ''}`
      const right = `${currency}${formatMoney(item.subtotal || (item.price * (item.qty || 1)) || 0)}`
      return renglonImporte(left, right, W)
    }),
    DASH,
    ...renglonImporte('Base imponible:', `${currency}${formatMoney(subtotal)}`, W),
    ...renglonImporte('ITBIS (18%):', `+${currency}${formatMoney(itbis)}`, W),
    ...(hasTip ? renglonImporte('Propina:', `+${currency}${formatMoney(tip)}`, W) : []),
    LINE,
    ...renglonImporte('TOTAL:', `${currency}${formatMoney(total)}`, W),
    LINE,
    ...(data.client_name ? [
      `Cliente: ${data.client_name}`,
      ...(data.client_rnc ? [`RNC: ${data.client_rnc}`] : []),
      LINE
    ] : []),
    center('¡Gracias por su visita!', W),
    LINE,
    '[CORTE]'
  ]

  if (isTestMode(printerName)) {
    writeTestOutput(lines)
    return
  }

  const isTCP = printerName && (IP_RE.test(printerName.trim()) || printerName.trim().startsWith('tcp://'))
  crono.etapa('plantilla')
  const printer = await createPrinter(printerName)
  if (isTCP) {
    const connected = await printer.isPrinterConnected()
    console.log('[printer] Connected:', connected, 'Printer:', printerName)
    if (!connected) {
      throw new Error(`Impresora no encontrada: ${printerName}`)
    }
  }

  // ── CAMINO NUEVO: la representación del e-CF certificado ─────────────────
  //
  // Todo sale del XML firmado, incluido el envío como línea y la base/ITBIS por línea.
  // Aquí no hay ni una cuenta: los importes se escriben tal como llegan, en texto.
  const F = fiscalDesdeRepresentacion(data)
  if (F) {
    // Una rechazada NO se imprime como factura fiscal: el papel diría que existe un
    // comprobante que la DGII no aceptó. El web ya no la manda, y esto es el cinturón.
    if (F.rechazada) {
      console.warn('[printer] comprobante rechazado, no se imprime como factura:', F.encf)
      throw new Error('La DGII no aceptó este comprobante: no se puede imprimir como factura fiscal')
    }

    const Rh = respaldoFiscal(data)
    printer.alignCenter()
    printer.println(LINE)
    const razonCab = F.emisorNombre || (Rh ? Rh.negocioNombre : '')
    printer.println(razonCab)
    const comercialCab = F.nombreComercial || (Rh ? Rh.negocioNombreComercial : '')
    if (comercialCab && comercialCab !== razonCab) {
      printer.println(comercialCab)
    }
    const rncCab = F.emisorRnc || (Rh ? Rh.negocioRnc : '')
    const dirCab = F.emisorDireccion || (Rh ? Rh.negocioDireccion : '')
    if (rncCab) printer.println(`RNC: ${rncCab}`)
    if (dirCab) printer.println(dirCab)
    printer.println(LINE)
    printer.bold(true)
    printer.println(F.titulo)
    printer.bold(false)
    printer.println(F.encf)
    printer.alignLeft()
    const fechaCab = F.fechaEmision || (Rh ? Rh.fecha : '')
    if (fechaCab) printer.println(`Fecha emision: ${fechaCab}`)
    if (F.venceSecuencia) printer.println(`Vence secuencia: ${F.venceSecuencia}`)
    if (F.ncfModificado) {
      printer.bold(true)
      printer.println(`e-NCF modificado: ${F.ncfModificado}`)
      printer.bold(false)
    }
    if (F.razonModificacion) printer.println(`Motivo: ${F.razonModificacion}`)
    if (F.compradorNombre) printer.println(`Cliente: ${F.compradorNombre}`)
    if (F.compradorRnc) printer.println(`RNC/Cedula: ${F.compradorRnc}`)
    printer.println(DASH)

    // ── SIN XML TODAVÍA: el papel se rellena con los datos de la venta ───
    const R = respaldoFiscal(data)
    if (F.lineas.length === 0 && !F.total && R) {
      R.items.forEach(i => {
        const left = `${i.qty}x ${i.name}`
        const right = `${cur}${formatMoney(i.subtotal)}`
        renglonImporte(left, right, W).forEach(l => printer.println(l))
      })
      if (R.descuento) renglonImporte('Descuento:', `-${cur}${formatMoney(R.descuento)}`, W).forEach(l => printer.println(l))
      if (R.envio) renglonImporte('Envio:', `${cur}${formatMoney(R.envio)}`, W).forEach(l => printer.println(l))
      printer.println(LINE)
      // SIN base ni ITBIS: los calcula la DGII por línea y sólo existen en el XML.
      renglonImporte('TOTAL:', `${cur}${formatMoney(R.total)}`, W).forEach(l => printer.println(l))
      printer.println(LINE)
      printer.alignCenter()
      await pieSinFirmaTermico(printer, F, paperWidth)
      printer.println('¡Gracias por su visita!')
      printer.println(LINE)
      printer.cut()
      if (isTCP) { await printer.execute() }
      else {
        const buf = printer.getBuffer()
        await sendRawToPrinter(buf, printerName)
        printer.clear()
      }
      return
    }

    F.lineas.forEach(l => {
      const left = l.cantidad ? `${l.cantidad}x ${l.nombre}` : l.nombre
      const right = `${cur}${l.monto}`
        renglonImporte(left, right, W).forEach(l => printer.println(l))
      // El descuento del cupón va DEBAJO de su línea, con sangría: es de esa línea y no
      // del total. Al final haría creer que se descuenta del total.
      if (l.descuento) {
        renglonImporte('   Descuento', `-${cur}${l.descuento}`, W).forEach(l => printer.println(l))
      }
    })

    printer.println(DASH)
    if (F.gravado) renglonImporte('Base imponible:', `${cur}${F.gravado}`, W).forEach(l => printer.println(l))
    if (F.itbis)   renglonImporte('ITBIS (18%):', `${cur}${F.itbis}`, W).forEach(l => printer.println(l))
    if (F.exento)  renglonImporte('Monto exento:', `${cur}${F.exento}`, W).forEach(l => printer.println(l))
    if (F.propina) renglonImporte('Propina legal:', `+${cur}${F.propina}`, W).forEach(l => printer.println(l))
    printer.println(LINE)
    renglonImporte('TOTAL:', `${cur}${F.total}`, W).forEach(l => printer.println(l))
    printer.println(LINE)

    printer.alignCenter()
    if (F.conQr) {
      printer.println(`Codigo de seguridad: ${F.rep.codigo_seguridad}`)
      printer.println(`Fecha de firma: ${F.rep.fecha_firma}`)
      printer.newLine()
      // La URL va tal cual: es la firmada. Raster por defecto; ver `imprimirQrTermico`
      // para por qué esto NO puede volver a ser `printer.raw()`.
      const comoSalio = await imprimirQrTermico(printer, F.rep.qr_url, paperWidth)
      crono.etapa('qr')
      console.log(`[printer] QR de ${F.encf} impreso por: ${comoSalio}`)
      printer.newLine()
      printer.println('Consulte este comprobante')
      printer.println('en la DGII escaneando el QR')
    } else {
      await pieSinFirmaTermico(printer, F, paperWidth)
    }
    printer.println('¡Gracias por su visita!')
    printer.println(LINE)
    printer.cut()

    if (isTCP) {
      crono.etapa('buffer')
      crono.etapa('buffer')
    try {
      await printer.execute()
    } finally {
      crono.etapa('red')
      crono.fin(`canal=red(${printerName}) intentos=1`)
    }
      crono.etapa('red')
      crono.fin(`canal=red(${printerName}) intentos=1`)
    } else {
      const buf = printer.getBuffer()
      await sendRawToPrinter(buf, printerName)
      printer.clear()
    }
    return
  }

  // ── CAMINO VIEJO: payload sin `representacion` ────────────────────────────
  // Lo usa un web anterior a octubre de 2026. Los importes ya no se calculan aquí —
  // llegan en `subtotal`/`itbis`— así que es correcto; lo único que no puede sacar es el
  // QR, porque la URL firmada no viaja en el contrato viejo.
  printer.alignCenter()
  printer.println(LINE)
  printer.println(bizName)
  if (legalName) printer.println(legalName)
  printer.println(`RNC: ${rnc}`)
  if (address) printer.println(address)
  printer.println(LINE)
  printer.bold(true)
  printer.println('COMPROBANTE FISCAL')
  printer.bold(false)
  printer.println(ncf)
  printer.println(ncfLabel)
  printer.alignLeft()
  printer.println(`Fecha: ${dateStr}`)
  printer.println(LINE)
  items.forEach(item => {
    const left = `${item.qty || 1}x ${item.name || ''}`
    const right = `${currency}${formatMoney(item.subtotal || (item.price * (item.qty || 1)) || 0)}`
    renglonImporte(left, right, W).forEach(l => printer.println(l))
  })
  printer.println(DASH)
  renglonImporte('Base imponible:', `${currency}${formatMoney(subtotal)}`, W).forEach(l => printer.println(l))
  renglonImporte('ITBIS (18%):', `+${currency}${formatMoney(itbis)}`, W).forEach(l => printer.println(l))
  if (hasTip) renglonImporte('Propina:', `+${currency}${formatMoney(tip)}`, W).forEach(l => printer.println(l))
  printer.println(LINE)
  renglonImporte('TOTAL:', `${currency}${formatMoney(total)}`, W).forEach(l => printer.println(l))
  printer.println(LINE)
  if (data.client_name) {
    printer.println(`Cliente: ${data.client_name}`)
    if (data.client_rnc) printer.println(`RNC: ${data.client_rnc}`)
    printer.println(LINE)
  }
  printer.alignCenter()
  printer.println('¡Gracias por su visita!')
  printer.println(LINE)
  printer.cut()
  if (isTCP) {
    crono.etapa('buffer')
    try {
      await printer.execute()
    } finally {
      crono.etapa('red')
      crono.fin(`canal=red(${printerName}) intentos=1`)
    }
  } else {
    const buf = printer.getBuffer()
    crono.etapa('buffer')
    try {
      await sendRawToPrinter(buf, printerName, crono)
    } finally {
      crono.etapa('spooler')
      crono.fin(`canal=local/usb intentos=1`)
    }
    printer.clear()
  }
}

async function printStationComanda(stationTitle, items, printerName, orderInfo, businessInfo, tableInfo = {}) {
  if (!printerName || printerName === '— No usar —') return

  const currency = businessInfo?.currency || store.get('businessCurrency', 'RD$')
  console.log('[printer] Using currency:', currency)

  const printMode = store.get('printMode', 'thermal')
  const paperWidth = store.get('paperWidth', '80mm')
  const crono = cronometro('comanda', stationTitle)
  crono.origen(orderInfo && orderInfo.created_at)
  
  const destino = etiquetaDestino(tableInfo, orderInfo)
  const shortId = (tableInfo?.order_id || orderInfo.id || orderInfo.order_number || '000000').slice(-6).toUpperCase()

  if (modoSistema(printMode, printerName)) {
    const html = generateStationComandaHTML(stationTitle, items, orderInfo, paperWidth, tableInfo)
    await printHTML(html, printerName)
    return
  }

  const { W, LINE } = anchoTermicoDeLaConfig()
  const now = new Date()
  const dateStr = now.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' }) + '  ' + now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })

  if (isTestMode(printerName)) {
    const lines = [
      LINE,
      center(`** ${stationTitle} - ${destino} **`),
      center(dateStr),
      LINE,
      ...(noteLines(orderInfo?.notes)),
      ...items.map(i => `${i.quantity || i.qty || 1}x ${i.name || i.product_name || ''}` + (i.notes ? `\n   * ${i.notes}` : '')),
      LINE,
      center(`Orden #${shortId}`),
      LINE,
      '[CORTE]'
    ]
    writeTestOutput(lines)
    return
  }

  const isTCP = printerName && (IP_RE.test(printerName.trim()) || printerName.trim().startsWith('tcp://'))
  crono.etapa('plantilla')
  const printer = await createPrinter(printerName)
  if (isTCP) {
    const connected = await printer.isPrinterConnected()
    console.log('[printer] Connected:', connected, 'Printer:', printerName)
    if (!connected) {
      throw new Error(`Impresora no encontrada: ${printerName}`)
    }
  }

  printer.alignCenter()
  printer.println(LINE)
  printer.bold(true)
  printer.println(`** ${stationTitle} - ${destino} **`)
  printer.bold(false)
  printer.println(dateStr)
  printer.println(LINE)
  printer.alignLeft()

  printComandaNote(printer, orderInfo?.notes)
  printComandaItems(printer, items)

  printer.alignCenter()
  printer.println(LINE)
  printer.println(`Orden #${shortId}`)
  printer.println(LINE)
  printer.cut()
  if (isTCP) {
    crono.etapa('buffer')
    try {
      await printer.execute()
    } finally {
      crono.etapa('red')
      crono.fin(`canal=red(${printerName}) intentos=1`)
    }
  } else {
    const buf = printer.getBuffer()
    crono.etapa('buffer')
    try {
      await sendRawToPrinter(buf, printerName, crono)
    } finally {
      crono.etapa('spooler')
      crono.fin(`canal=local/usb intentos=1`)
    }
    printer.clear()
  }
}

function generateStationComandaHTML(stationTitle, items, orderInfo, paperWidth, tableInfo = {}) {
  const now = new Date()
  const dateStr = now.toLocaleDateString('es-DO', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })
  const destino = etiquetaDestino(tableInfo, orderInfo)
  const shortId = (tableInfo?.order_id || orderInfo.id || orderInfo.order_number || '000000').slice(-6).toUpperCase()

  const itemsHtml = items.map(item => {
    const qty = item.quantity || item.qty || 1
    const name = item.name || item.product_name || ''
    const notes = item.notes || item.special_instructions || ''
    return `
      <div style="padding: 3px 0; font-size: 1.1em;">
        <span class="bold">${qty}x</span> ${name}
        ${notes ? `<div class="notes">* ${notes}</div>` : ''}
      </div>
    `
  }).join('')

  const bodyContent = `
    <div class="header center">
      <div class="text-large">** ${stationTitle} **</div>
      <div class="tag" style="font-size: 1.15em;">${destino}</div>
      <div class="business-details" style="margin-top: 4px;">${dateStr}</div>
    </div>
    
    ${noteHtml(orderInfo?.notes)}
    <div class="divider"></div>
    
    <div>
      ${itemsHtml}
    </div>
    
    <div class="divider-double"></div>
    
    <div class="footer center bold">
      Orden #${shortId}
    </div>
  `

  return getBaseHTML(getReceiptStyles(paperWidth), bodyContent)
}

async function printKitchenComanda(items, printerName, orderInfo, businessInfo) {
  return await printStationComanda('COMANDA COCINA', items, printerName, orderInfo, businessInfo)
}

async function printBarComanda(items, printerName, orderInfo, businessInfo) {
  return await printStationComanda('COMANDA BAR', items, printerName, orderInfo, businessInfo)
}

// ─── Cierre de Caja ───────────────────────────────────────────────────────────
async function printClosingReport(data, printerName) {
  const currency = data.currency || store.get('businessCurrency', 'RD$')
  const printMode = store.get('printMode', 'thermal')
  const paperWidth = store.get('paperWidth', '80mm')

  const { W, LINE, DASH } = anchoTermicoDeLaConfig()

  const bizName = data.business_name || store.get('businessName', 'MI NEGOCIO')
  const openedAt = data.opened_at || ''
  const closedAt = data.closed_at || ''
  const cashierName = data.cashier_name || null
  const openingCash = parseFloat(data.opening_cash || 0)
  const totalSales = parseFloat(data.total_sales || 0)
  const totalCash = parseFloat(data.total_cash || 0)
  const totalCard = parseFloat(data.total_card || 0)
  // Transferencia (septiembre 2026). Los emisores viejos no mandan la clave y cae a 0,
  // que aquí es el neutro correcto: la línea solo se imprime si hay monto.
  const totalTransfer = parseFloat(data.total_transfer || 0)
  // CIERRE CIEGO: el empleado cuenta el efectivo sin ver cuánto se espera, para que un
  // faltante no se pueda "ajustar". Quien emite NO manda los montos del turno cuando es
  // ciego —el control vive en el origen, no en este bridge, que se actualiza por su
  // cuenta— así que aquí ya llegan en 0. La bandera sirve para no imprimir un arqueo
  // lleno de ceros en vez de omitir las líneas.
  const blind = data.blind === true
  const totalOrders = data.total_orders || 0
  const expectedCash = parseFloat(data.expected_cash || 0)
  const closingCash = parseFloat(data.closing_cash || 0)
  const diff = parseFloat(data.cash_difference || 0)
  const diffSign = diff >= 0 ? '+' : ''
  const notes = data.notes || null

  if (isTestMode(printerName)) {
    writeTestOutput([
      center(bizName, W),
      center('CIERRE DE CAJA', W),
      center(closedAt, W),
      ...(cashierName ? [center(`Cajero/a: ${cashierName}`, W)] : []),
      DASH,
      ...renglonImporte('Apertura:', openedAt, W),
      ...renglonImporte('Efectivo apertura:', `${currency}${formatMoney(openingCash)}`, W),
      DASH,
      // Todo el dinero del turno bajo UNA sola puerta: en un cierre ciego basta con que
      // una línea de importe se escape para que el control no sirva.
      ...(blind ? [] : [
        ...renglonImporte('Total ventas:', `${currency}${formatMoney(totalSales)}`, W),
        ...renglonImporte('  Efectivo:', `${currency}${formatMoney(totalCash)}`, W),
        ...renglonImporte('  Tarjeta:', `${currency}${formatMoney(totalCard)}`, W),
        ...(totalTransfer > 0 ? renglonImporte('  Transferencia:', `${currency}${formatMoney(totalTransfer)}`, W) : []),
      ]),
      ...renglonImporte('  Ordenes:', String(totalOrders), W),
      DASH,
      ...(blind ? [] : renglonImporte('Efectivo esperado:', `${currency}${formatMoney(expectedCash)}`, W)),
      // El contado SÍ sale en el ciego: es lo que el propio empleado acaba de declarar.
      ...renglonImporte('Efectivo contado:', `${currency}${formatMoney(closingCash)}`, W),
      LINE,
      ...(blind ? [] : renglonImporte('Diferencia:', `${diffSign}${currency}${formatMoney(diff)}`, W)),
      ...(notes ? [DASH, `Nota: ${notes}`] : []),
      DASH,
      center('Powered by TitiMenu', W),
      '[CORTE]'
    ])
    return
  }

  if (modoSistema(printMode, printerName)) {
    const html = generateClosingReportHTML(data, bizName, currency)
    await printHTML(html, printerName)
    return
  }

  const isTCP = printerName && (IP_RE.test(printerName.trim()) || printerName.trim().startsWith('tcp://'))
  const printer = await createPrinter(printerName)
  if (isTCP) {
    const connected = await printer.isPrinterConnected()
    console.log('[printer] Connected:', connected, 'Printer:', printerName)
    if (!connected) {
      throw new Error(`Impresora no encontrada: ${printerName}`)
    }
  }

  printer.alignCenter()
  printer.bold(true)
  printer.setTextSize(1, 1)
  printer.println(bizName)
  printer.setTextSize(0, 0)
  printer.bold(false)
  printer.println('CIERRE DE CAJA')
  printer.println(closedAt)
  if (cashierName) printer.println(`Cajero/a: ${cashierName}`)
  printer.println(DASH)
  printer.alignLeft()
  renglonImporte('Apertura:', openedAt, W).forEach(l => printer.println(l))
  renglonImporte('Efectivo apertura:', `${currency}${formatMoney(openingCash)}`, W).forEach(l => printer.println(l))
  printer.println(DASH)
  if (!blind) {
    printer.bold(true)
    renglonImporte('Total ventas:', `${currency}${formatMoney(totalSales)}`, W).forEach(l => printer.println(l))
    printer.bold(false)
    renglonImporte('  Efectivo:', `${currency}${formatMoney(totalCash)}`, W).forEach(l => printer.println(l))
    renglonImporte('  Tarjeta:', `${currency}${formatMoney(totalCard)}`, W).forEach(l => printer.println(l))
    // Solo si hubo: un negocio que no cobra por transferencia no ve una línea en cero, y
    // así el arqueo de los que ya existen no cambia.
    if (totalTransfer > 0) {
      renglonImporte('  Transferencia:', `${currency}${formatMoney(totalTransfer)}`, W).forEach(l => printer.println(l))
    }
  }
  renglonImporte('  Ordenes:', String(totalOrders), W).forEach(l => printer.println(l))
  printer.println(DASH)
  if (!blind) {
    renglonImporte('Efectivo esperado:', `${currency}${formatMoney(expectedCash)}`, W).forEach(l => printer.println(l))
  }
  renglonImporte('Efectivo contado:', `${currency}${formatMoney(closingCash)}`, W).forEach(l => printer.println(l))
  printer.println(LINE)
  if (!blind) {
    printer.bold(true)
    renglonImporte('Diferencia:', `${diffSign}${currency}${formatMoney(diff)}`, W).forEach(l => printer.println(l))
    printer.bold(false)
  }
  if (notes) {
    printer.println(DASH)
    printer.println(`Nota: ${notes}`)
  }
  printer.println(DASH)
  printer.alignCenter()
  printer.println('Powered by TitiMenu')
  printer.cut()

  if (isTCP) {
    await printer.execute()
  } else {
    const buf = printer.getBuffer()
    await sendRawToPrinter(buf, printerName)
    printer.clear()
  }
}

function generateClosingReportHTML(data, bizName, currency) {
  const diff = parseFloat(data.cash_difference || 0)
  const diffSign = diff >= 0 ? '+' : ''
  const fmt = (n) => Number(n || 0).toLocaleString()
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Cierre de Caja</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box;}
  body{font-family:'Courier New',monospace;font-size:12px;width:80mm;max-width:80mm;padding:4mm;color:#000;}
  .c{text-align:center;} .b{font-weight:bold;} .xl{font-size:16px;}
  .div{border-top:1px dashed #000;margin:5px 0;} .div2{border-top:2px solid #000;margin:5px 0;}
  .row{display:flex;justify-content:space-between;margin:2px 0;}
  @media print{body{margin:0;}@page{margin:4mm;size:80mm auto;}}
</style></head><body>
  <div class="c b xl">${bizName}</div>
  <div class="c b">CIERRE DE CAJA</div>
  <div class="c" style="font-size:10px">${data.closed_at || ''}</div>
  ${data.cashier_name ? `<div class="c" style="font-size:10px">Cajero/a: ${data.cashier_name}</div>` : ''}
  <div class="div"></div>
  <div class="row"><span>Apertura</span><span>${data.opened_at || ''}</span></div>
  <div class="row"><span>Efectivo apertura</span><span>${currency}${fmt(data.opening_cash)}</span></div>
  <div class="div"></div>
  ${data.blind === true ? '' : `
  <div class="row b"><span>Total ventas</span><span>${currency}${fmt(data.total_sales)}</span></div>
  <div class="row"><span>  Efectivo</span><span>${currency}${fmt(data.total_cash)}</span></div>
  <div class="row"><span>  Tarjeta</span><span>${currency}${fmt(data.total_card)}</span></div>
  ${parseFloat(data.total_transfer || 0) > 0 ? `<div class="row"><span>  Transferencia</span><span>${currency}${fmt(data.total_transfer)}</span></div>` : ''}
  `}
  <div class="row"><span>  Ordenes</span><span>${data.total_orders ?? 0}</span></div>
  <div class="div"></div>
  ${data.blind === true ? '' : `<div class="row"><span>Efectivo esperado</span><span>${currency}${fmt(data.expected_cash)}</span></div>`}
  <div class="row"><span>Efectivo contado</span><span>${currency}${fmt(data.closing_cash)}</span></div>
  <div class="div2"></div>
  ${data.blind === true ? '' : `<div class="row b"><span>Diferencia</span><span>${diffSign}${currency}${fmt(diff)}</span></div>`}
  ${data.notes ? `<div class="div"></div><div style="font-size:10px">Nota: ${data.notes}</div>` : ''}
  <div class="div"></div>
  <div class="c" style="font-size:10px">Powered by TitiMenu</div>
</body></html>`
}

module.exports = {
  getUSBPrinters,
  isDrink,
  printPOSReceipt,
  printFiscalReceipt,
  printTableComanda,
  printDeliveryTicket,
  printTestPage,
  printKitchenComanda,
  printBarComanda,
  printClosingReport,
  TEST_PRINTER_NAME,
  // Expuesta para poder CAREAR el papel del modo sistema sin una impresora delante:
  // se genera el HTML y se saca con `printToPDF`. Así se cazó el QR que no salía.
  generateFiscalReceiptHTML
}