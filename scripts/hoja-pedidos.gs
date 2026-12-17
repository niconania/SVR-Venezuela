/**
 * SVR Venezuela — recepción de pedidos de la tienda online
 *
 * Este archivo NO corre en el sitio web. Se pega dentro de Google Apps Script.
 *
 * ── QUÉ HACE ────────────────────────────────────────────────────────
 * Recibe cada pedido de svr-venezuela.com/tienda y lo escribe como una
 * fila en una hoja de cálculo. La hoja la crea él solo la primera vez
 * que llega un pedido: no hay que crear nada a mano.
 *
 * También recibe las participaciones del sorteo SVR × Blua Clinic
 * (svr-venezuela.com/blua): pestaña «Sorteo Blua» en la misma hoja, la
 * foto de la factura en Drive y un correo a jmedicalas@ con la foto.
 *
 * ── CÓMO INSTALARLO ─────────────────────────────────────────────────
 *  1. Pega TODO este archivo en Código.gs (borra lo que haya).
 *  2. Guarda con Cmd+S.
 *  3. ⚙️ Configuración del proyecto → Propiedades de la secuencia de
 *     comandos → Agregar propiedad:   CLAVE_ADMIN = (la clave del panel
 *     de agotados). Sin esta propiedad el panel queda cerrado para todos;
 *     los pedidos siguen entrando con normalidad.
 *  4. Implementar → Gestionar implementaciones → lápiz ✏️
 *     → Versión: Nueva versión → Implementar.
 *  5. Elige «autorizarPermisos» arriba y dale a Ejecutar UNA vez (acepta
 *     el permiso nuevo «conectarse a un servicio externo»: el script lee
 *     el catálogo y la tasa del sitio para calcular el total del pedido).
 *  6. Abre la URL /exec en el navegador: debe decir que está activo.
 *  7. Informe semanal por correo: ver el apartado «INFORME SEMANAL DE VENTAS»
 *     al final de este archivo (hay que ejecutar «instalarInformeSemanal» una vez).
 *
 * ── SEGURIDAD (auditoría del 1-dic-2026) ───────────────────────────
 * Este script recibe datos de cualquiera en internet, así que NO se fía
 * de lo que manda el navegador: valida cantidades y productos, recalcula
 * el total con los precios reales, revisa que el comprobante sea de
 * verdad una imagen o un PDF, neutraliza las fórmulas de la hoja, limita
 * la frecuencia de pedidos y bloquea los intentos de adivinar la clave.
 */

var NOMBRE_HOJA = 'SVR Venezuela — Pedidos tienda online';

/* Clave para entrar a la pantalla de agotados (svr-venezuela.com/tienda/4dm1n/).
   NO se escribe en este archivo: el repositorio de GitHub es público. Vive
   en las Propiedades de la secuencia de comandos (ver paso 3 arriba), y se
   compara aquí, en el servidor: nunca viaja al navegador de nadie. Para
   cambiarla, edita esa propiedad y vuelve a implementar una versión nueva.
   Si no hay clave guardada, nadie entra (una clave vacía no vale). */
var MAX_FALLOS_CLAVE = 5;        // intentos fallidos seguidos…
var BLOQUEO_CLAVE_SEG = 900;     // …y la clave queda bloqueada 15 minutos

/* Compara sin cortar en la primera letra distinta (no deja pistas por tiempo). */
function iguales(a, b) {
  a = String(a); b = String(b);
  var dif = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) {
    dif |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return dif === 0;
}

/** 'ok' | 'mal' | 'bloqueado'. Tras 5 fallos seguidos nadie entra durante 15 minutos. */
function estadoClave(clave) {
  var cache = CacheService.getScriptCache();
  var fallos = Number(cache.get('fallos-clave') || 0);
  if (fallos >= MAX_FALLOS_CLAVE) return 'bloqueado';
  var guardada = PropertiesService.getScriptProperties().getProperty('CLAVE_ADMIN');
  if (!!guardada && iguales(clave === undefined || clave === null ? '' : clave, guardada)) {
    if (fallos) cache.remove('fallos-clave');
    return 'ok';
  }
  cache.put('fallos-clave', String(fallos + 1), BLOQUEO_CLAVE_SEG);
  return 'mal';
}

function claveValida(clave) { return estadoClave(clave) === 'ok'; }

/* Las columnas nuevas se agregan SIEMPRE al final: así las filas que ya
   están en la hoja no se descuadran. Por eso 'Cupón', 'Descuento %' y
   'Total con descuento' siguen aquí aunque los cupones estén apagados:
   quedan vacías, y quitarlas movería de lugar todo lo que viene después. */
var ENCABEZADOS = [
  'Fecha', 'Estado', 'Nombre y apellido', 'Cédula', 'Teléfono',
  'Entrega', 'Transporte', 'Ciudad / Dirección',
  'Productos', 'Unidades', 'Total USD', 'Tasa BCV', 'Total Bs', 'Notas',
  'Cupón', 'Descuento %', 'Total con descuento', 'Ubicación GPS', 'Comprobante', 'Aviso de stock', 'Fuera de horario',
  'Detalle de precios (SKU:cantidad:precio)'
];

var ANCHOS = [140, 90, 190, 110, 120, 210, 100, 260, 420, 80, 90, 100, 110, 200,
              110, 100, 140, 260, 260, 240, 190, 260];

/* ── Utilidades de seguridad ────────────────────────────────────────── */

/** Texto limpio para escribir en la hoja o en un correo: sin saltos de línea y
 *  sin que Google Sheets lo tome por una fórmula (un texto que empiece por
 *  = + - @ se ejecutaría al abrir la hoja). */
function txt(v, max) {
  var t = String(v === undefined || v === null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 200);
  return /^[=+\-@]/.test(t) ? "'" + t : t;
}

/** Límite de frecuencia: true si todavía cabe otra, false si ya se pasó. */
function limitar(clave, max, segundos) {
  var cache = CacheService.getScriptCache();
  var k = 'lim-' + String(clave).slice(0, 200);
  var n = Number(cache.get(k) || 0);
  if (n >= max) return false;
  cache.put(k, String(n + 1), segundos);
  return true;
}

/** Tipo REAL del archivo según sus primeros bytes (no el que declare el
 *  navegador). Devuelve el tipo o null si no es imagen ni PDF permitido. */
function detectarTipo(b) {
  if (!b || b.length < 12) return null;
  function es(desde, cod) { for (var i = 0; i < cod.length; i++) if ((b[desde + i] & 255) !== cod[i]) return false; return true; }
  if (es(0, [0xFF, 0xD8, 0xFF])) return 'image/jpeg';
  if (es(0, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) return 'image/png';
  if (es(0, [0x25, 0x50, 0x44, 0x46, 0x2D])) return 'application/pdf';
  if (es(0, [0x52, 0x49, 0x46, 0x46]) && es(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
  if (es(4, [0x66, 0x74, 0x79, 0x70]) && /^(heic|heix|hevc|heim|mif1|msf1|heif)$/.test(String.fromCharCode(b[8] & 255, b[9] & 255, b[10] & 255, b[11] & 255))) return 'image/heic';
  return null;
}
var EXT_TIPO = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf', 'image/webp': 'webp', 'image/heic': 'heic' };
var MAX_ARCHIVO = 10 * 1024 * 1024;     // 10 MB ya decodificado

/** Decodifica "data:...;base64,XXXX" y comprueba tamaño y tipo real. → { bytes, tipo } o null */
function leerArchivoData(datos) {
  var partes = String(datos || '').match(/^data:[^;,]*;base64,([\s\S]+)$/);
  if (!partes) return null;
  var bytes;
  try { bytes = Utilities.base64Decode(partes[1]); } catch (err) { return null; }
  if (!bytes.length || bytes.length > MAX_ARCHIVO) return null;
  var tipo = detectarTipo(bytes);
  return tipo ? { bytes: bytes, tipo: tipo } : null;
}

/** Catálogo y tasa del sitio publicado: la verdad con la que se recalcula todo. */
var URL_SITIO = 'https://svr-venezuela.com/';

function leerDelSitio(ruta, cacheKey, segundos, reducir) {
  var cache = CacheService.getScriptCache();
  var vivo = cache.get(cacheKey);
  if (vivo) { try { return JSON.parse(vivo); } catch (e) { /* se vuelve a pedir */ } }
  var props = PropertiesService.getScriptProperties();
  try {
    var r = UrlFetchApp.fetch(URL_SITIO + ruta + '?v=' + new Date().getTime(), { muteHttpExceptions: true });
    if (r.getResponseCode() === 200) {
      var obj = reducir(JSON.parse(r.getContentText()));
      if (obj) {
        var t = JSON.stringify(obj);
        cache.put(cacheKey, t, segundos);
        if (props.getProperty('RESPALDO_' + cacheKey) !== t) props.setProperty('RESPALDO_' + cacheKey, t);
        return obj;
      }
    }
  } catch (err) { /* sigue con la última copia buena */ }
  try { return JSON.parse(props.getProperty('RESPALDO_' + cacheKey) || 'null'); } catch (e2) { return null; }
}

/** { slug: { sku, nombre, presentacion, precio } } */
function catalogo() {
  return leerDelSitio('products.json', 'CATALOGO', 600, function (j) {
    var out = {}, n = 0;
    ((j && j.productos) || []).forEach(function (p) {
      if (p && /^[a-z0-9][a-z0-9-]{1,58}$/.test(String(p.slug)) && precioValido(p.precio) !== null) {
        out[p.slug] = { sku: String(p.sku || ''), nombre: String(p.nombre || ''), presentacion: String(p.presentacion || ''), precio: precioValido(p.precio) };
        n++;
      }
    });
    return n ? out : null;
  });
}

/** { tasas: [tasa de hoy, tasa del día siguiente si ya está publicada] } */
function tasasDelSitio() {
  return leerDelSitio('tasa.json', 'TASA', 300, function (j) {
    var t = [];
    if (j && Number(j.tasa) > 0) t.push(Number(j.tasa));
    if (j && j.siguiente && Number(j.siguiente.tasa) > 0) t.push(Number(j.siguiente.tasa));
    return t.length ? { tasas: t } : null;
  });
}

/**
 * Valida el pedido que manda el navegador y recalcula el total con los
 * precios reales. Devuelve { ok:false, error } o { ok:true, p:{…} } con los
 * datos ya limpios y verificados.
 */
var MAX_LINEAS = 24;
var MAX_CANTIDAD = 50;
var ENTREGAS = ['Delivery gratis en Caracas', 'Envío nacional (cobro a destino)'];
var TRANSPORTES = ['Zoom', 'MRW', 'Tealca'];

function prepararPedido(d) {
  var nombre = txt(d.nombre, 80), cedula = txt(d.cedula, 20), telefono = txt(d.telefono, 20), destino = txt(d.destino, 200);
  var entrega = String(d.entrega || '');
  if (nombre.length < 3 || cedula.replace(/\D/g, '').length < 6 || telefono.replace(/\D/g, '').length < 10 || destino.length < 3) return { ok: false, error: 'datos' };
  if (ENTREGAS.indexOf(entrega) === -1) return { ok: false, error: 'entrega' };
  var nacional = entrega === ENTREGAS[1];
  var transporte = nacional ? txt(d.transporte, 10) : '';
  if (nacional && TRANSPORTES.indexOf(transporte) === -1) return { ok: false, error: 'entrega' };

  // Ubicación: obligatoria en delivery a Caracas, con el formato que genera la tienda.
  var gps = String(d.gps || '');
  if (gps && !/^https:\/\/www\.google\.com\/maps\?q=-?\d{1,3}\.\d{1,8},-?\d{1,3}\.\d{1,8}$/.test(gps)) return { ok: false, error: 'gps' };
  if (!nacional && !gps) return { ok: false, error: 'gps' };

  // Productos y cantidades: enteros de 1 a MAX_CANTIDAD, productos que existen.
  if (!(d.items instanceof Array) || !d.items.length || d.items.length > MAX_LINEAS) return { ok: false, error: 'items' };
  var cat = catalogo();
  var porSlug = {}, orden = [];
  for (var i = 0; i < d.items.length; i++) {
    var it = d.items[i];
    var slug = it && typeof it.slug === 'string' ? it.slug : '';
    var cant = it ? it.cantidad : null;
    if (!/^[a-z0-9][a-z0-9-]{1,58}$/.test(slug)) return { ok: false, error: 'items' };
    if (typeof cant !== 'number' || cant % 1 !== 0 || cant < 1 || cant > MAX_CANTIDAD) return { ok: false, error: 'cantidad' };
    if (cat && !cat[slug]) return { ok: false, error: 'items' };
    if (!porSlug[slug]) { porSlug[slug] = 0; orden.push(slug); }
    porSlug[slug] += cant;
    if (porSlug[slug] > MAX_CANTIDAD) return { ok: false, error: 'cantidad' };
  }

  // Total con los precios reales (lista + cambios del admin), no con los del navegador.
  var avisos = [];
  var lineas = orden.map(function (slug) { return { slug: slug, cantidad: porSlug[slug] }; });
  var total = null, unidades = 0, textoProductos = '', detalle = [];
  if (cat) {
    var cambios = leerPreciosCrudos();
    total = 0;
    textoProductos = lineas.map(function (l) {
      var c = cat[l.slug], o = cambios[l.slug];
      var precio = (o && precioValido(o.p) !== null) ? precioValido(o.p) : c.precio;
      var oferta = (o && o.a && o.a > precio) ? ' (oferta -' + Math.round((1 - precio / o.a) * 100) + '%)' : '';
      total += precio * l.cantidad; unidades += l.cantidad;
      detalle.push(c.sku + ':' + l.cantidad + ':' + redondear2(precio).toFixed(2));   // lo que usa el informe semanal
      return l.cantidad + ' × ' + c.sku + ' ' + c.nombre + ' ' + c.presentacion + oferta;
    }).join(' | ');
    total = redondear2(total);
    var delCliente = Number(d.totalUsd);
    if (!isFinite(delCliente) || Math.abs(delCliente - total) > 0.01) {
      avisos.push('TOTAL DEL NAVEGADOR DISTINTO: el cliente mandó $' + txt(d.totalUsd, 12) + ' y el servidor calcula $' + total.toFixed(2));
    }
  } else {
    // El sitio no respondió ni hay copia guardada: el pedido no se pierde, pero se marca.
    lineas.forEach(function (l) { unidades += l.cantidad; });
    textoProductos = txt(d.productos, 400);
    total = Number(d.totalUsd) > 0 ? redondear2(Number(d.totalUsd)) : '';
    avisos.push('TOTAL SIN VERIFICAR: no se pudo leer el catálogo del sitio');
  }

  // Tasa: la del sitio (hoy o la del día siguiente); la del navegador solo si es creíble.
  var ts = tasasDelSitio(), tasa = Number(d.tasa);
  if (ts) {
    var base = ts.tasas[0];
    var coincide = isFinite(tasa) && tasa > 0 && ts.tasas.some(function (t) { return Math.abs(t - tasa) / t < 0.02; });
    if (!coincide) { if (d.tasa) avisos.push('Tasa del navegador fuera de rango: se usó ' + base); tasa = base; }
  } else if (!(isFinite(tasa) && tasa > 0)) { tasa = ''; }
  var totalBs = (total !== '' && tasa !== '') ? redondear2(total * tasa) : '';

  return { ok: true, p: {
    nombre: nombre, cedula: cedula, telefono: telefono, entrega: entrega, transporte: transporte, destino: destino,
    gps: gps, lineas: lineas, productos: textoProductos, unidades: unidades, totalUsd: total,
    tasa: tasa === '' ? '' : tasa, totalBs: totalBs, avisos: avisos, fueraDeHorario: txt(d.fueraDeHorario, 80),
    detalle: detalle.join(';')
  } };
}

/**
 * Devuelve la hoja de pedidos. La primera vez la crea en tu Drive y
 * guarda su identificador, para usar siempre la misma de ahí en adelante.
 */
function obtenerHoja() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('ID_HOJA');
  var libro = null;

  if (id) {
    try { libro = SpreadsheetApp.openById(id); }
    catch (err) { libro = null; }   // la borraron o la movieron: se crea otra
  }

  if (!libro) {
    libro = SpreadsheetApp.create(NOMBRE_HOJA);
    props.setProperty('ID_HOJA', libro.getId());
  }

  var hoja = libro.getSheets()[0];

  // Deja los encabezados listos la primera vez.
  if (hoja.getLastRow() === 0) {
    hoja.appendRow(ENCABEZADOS);
    formatearEncabezados(hoja);
  } else if (hoja.getLastColumn() < ENCABEZADOS.length) {
    // La hoja es de una versión anterior: se completan las columnas
    // que faltan al final, sin tocar lo que ya está escrito.
    var desde = hoja.getLastColumn() + 1;
    var nuevas = ENCABEZADOS.slice(desde - 1);
    hoja.getRange(1, desde, 1, nuevas.length).setValues([nuevas]);
    formatearEncabezados(hoja);
  }

  return hoja;
}

function formatearEncabezados(hoja) {
  hoja.getRange(1, 1, 1, ENCABEZADOS.length)
      .setFontWeight('bold')
      .setBackground('#1a1a1a')
      .setFontColor('#ffffff')
      .setVerticalAlignment('middle');
  hoja.setRowHeight(1, 34);
  hoja.setFrozenRows(1);
  for (var i = 0; i < ANCHOS.length; i++) hoja.setColumnWidth(i + 1, ANCHOS[i]);
}

/* ── Comprobantes de pago ───────────────────────────────────────────
   La tienda manda la captura ya reducida, en base64. Aquí se guarda
   como archivo en tu Drive y se adjunta al correo de administración.
   El archivo queda PRIVADO: solo lo ve quien tenga acceso a tu Drive. */

var CARPETA_COMPROBANTES = 'SVR — Comprobantes de pago';

function carpetaComprobantes() {
  var it = DriveApp.getFoldersByName(CARPETA_COMPROBANTES);
  return it.hasNext() ? it.next() : DriveApp.createFolder(CARPETA_COMPROBANTES);
}

/**
 * Guarda el comprobante (ya validado por leerArchivoData: es de verdad una
 * imagen o un PDF y pesa menos de 10 MB) y devuelve { archivo, url }.
 * Nunca lanza: un problema con Drive no debe tumbar el pedido.
 */
function guardarComprobante(archivoLeido, nombreCliente) {
  if (!archivoLeido) return { vacio: true };
  try {
    var ext = EXT_TIPO[archivoLeido.tipo];
    var sello = Utilities.formatDate(new Date(), 'America/Caracas', 'yyyy-MM-dd HH-mm');
    var nombre = sello + ' - ' + String(nombreCliente || 'cliente').replace(/[\\/:*?"<>|]/g, '').slice(0, 40) + '.' + ext;

    var blob = Utilities.newBlob(archivoLeido.bytes, archivoLeido.tipo, nombre);
    var archivo = carpetaComprobantes().createFile(blob);
    return { archivo: archivo, url: archivo.getUrl() };
  } catch (err) {
    // El pedido sigue su curso, pero se dice por qué falló el archivo.
    return { error: String(err).slice(0, 180) };
  }
}

/* ── Inventario ─────────────────────────────────────────────────────
   Una fila por producto en la pestaña «Inventario». La columna Stock
   puede estar VACÍA: eso significa «sin control», y el producto se
   vende sin descontar nada. En cuanto se escribe un número, ese
   producto pasa a llevar cuenta y se descuenta con cada pedido.

   Así se puede activar el control uno por uno, a medida que se cuenta
   el inventario real, sin apagar la tienda mientras tanto. */

var HOJA_INVENTARIO = 'Inventario';
var INV_ENCABEZADOS = ['Producto', 'SKU', 'Slug', 'Stock', 'Actualizado'];

function obtenerHojaInventario() {
  var libro = obtenerHoja().getParent();
  var h = libro.getSheetByName(HOJA_INVENTARIO);
  if (!h) {
    h = libro.insertSheet(HOJA_INVENTARIO);
    h.appendRow(INV_ENCABEZADOS);
    h.getRange(1, 1, 1, INV_ENCABEZADOS.length)
      .setFontWeight('bold').setBackground('#1a1a1a').setFontColor('#ffffff');
    h.setFrozenRows(1);
    [260, 140, 200, 90, 150].forEach(function (a, i) { h.setColumnWidth(i + 1, a); });
    h.hideColumns(3);        // el slug es de uso interno
  }
  return h;
}

/** Devuelve { slug: {stock: number|null, fila: n} }. null = sin control. */
function leerInventario() {
  var h = obtenerHojaInventario();
  var inv = {};
  if (h.getLastRow() < 2) return inv;
  var filas = h.getRange(2, 1, h.getLastRow() - 1, INV_ENCABEZADOS.length).getValues();
  for (var i = 0; i < filas.length; i++) {
    var slug = String(filas[i][2]).trim();
    if (!slug) continue;
    var v = filas[i][3];
    var stock = (v === '' || v === null) ? null : Number(v);
    inv[slug] = { stock: (isNaN(stock) ? null : stock), fila: i + 2 };
  }
  return inv;
}

/** Crea las filas que falten, sin tocar los stocks ya escritos. */
function sembrarInventario(productos) {
  if (!productos || !productos.length) return leerInventario();
  var h = obtenerHojaInventario();
  var inv = leerInventario();
  var nuevas = [];
  for (var i = 0; i < productos.length; i++) {
    var p = productos[i];
    if (!p || !/^[a-z0-9][a-z0-9-]{1,58}$/.test(String(p.slug)) || inv[p.slug]) continue;
    nuevas.push([txt(p.nombre, 80), txt(p.sku, 30), p.slug, '', '']);
  }
  if (nuevas.length) {
    h.getRange(h.getLastRow() + 1, 1, nuevas.length, INV_ENCABEZADOS.length).setValues(nuevas);
  }
  return leerInventario();
}

/** Escribe los stocks que manda la pantalla de administración. */
function guardarInventario(cambios) {
  var h = obtenerHojaInventario();
  var inv = leerInventario();
  var sello = new Date().toLocaleString('es-VE');
  for (var slug in cambios) {
    if (!inv[slug]) continue;
    var v = cambios[slug];
    var valor = (v === null || v === '' || v === undefined) ? '' : Math.max(0, Math.floor(Number(v)) || 0);
    h.getRange(inv[slug].fila, 4).setValue(valor);
    h.getRange(inv[slug].fila, 5).setValue(sello);
  }
  return leerInventario();
}

/**
 * Descuenta el stock de un pedido. Usa un candado para que dos pedidos
 * simultáneos no vendan la misma última unidad.
 * Devuelve { faltantes: [...] } con lo que no alcanzó, si hubo algo.
 */
function descontarStock(items) {
  if (!items || !items.length) return { faltantes: [] };

  var lock = LockService.getScriptLock();
  try { lock.waitLock(20000); }
  catch (err) { return { faltantes: [], error: 'ocupado' }; }

  try {
    var h = obtenerHojaInventario();
    var inv = leerInventario();
    var faltantes = [];
    var sello = new Date().toLocaleString('es-VE');

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var reg = inv[it.slug];
      if (!reg || reg.stock === null) continue;      // sin control: no se toca

      var cant = Math.floor(Number(it.cantidad));
      if (!isFinite(cant) || cant < 1) continue;      // defensa extra: nunca suma ni resta algo raro
      var quedan = reg.stock - cant;
      if (quedan < 0) {
        faltantes.push(it.slug + ' (pidió ' + cant + ', había ' + reg.stock + ')');
        quedan = 0;
      }
      h.getRange(reg.fila, 4).setValue(quedan);
      h.getRange(reg.fila, 5).setValue(sello);
    }
    return { faltantes: faltantes };
  } catch (err) {
    return { faltantes: [], error: String(err).slice(0, 120) };
  } finally {
    lock.releaseLock();
  }
}

/** Para la tienda: solo lo que necesita saber, sin números de fila. */
function inventarioPublico() {
  var inv = leerInventario(), out = {};
  for (var slug in inv) if (inv[slug].stock !== null) out[slug] = inv[slug].stock;
  return out;
}

/** Para la pantalla de administración: incluye los que están sin control. */
function inventarioPlano(inv) {
  var out = {};
  for (var slug in inv) out[slug] = inv[slug].stock;   // null = sin control
  return out;
}

/* ── Productos agotados ─────────────────────────────────────────────
   Marca manual, independiente del stock. Sirve para retirar algo de
   la venta aunque haya unidades (un lote dañado, por ejemplo). */

function leerAgotados() {
  var raw = PropertiesService.getScriptProperties().getProperty('AGOTADOS');
  try { return raw ? JSON.parse(raw) : []; }
  catch (err) { return []; }
}

function guardarAgotados(lista) {
  if (!lista || !lista.length) {
    PropertiesService.getScriptProperties().deleteProperty('AGOTADOS');
    return [];
  }
  var limpia = [];
  for (var i = 0; i < lista.length && i < 200; i++) {
    var s = String(lista[i]).slice(0, 60);
    if (s && limpia.indexOf(s) === -1) limpia.push(s);
  }
  PropertiesService.getScriptProperties().setProperty('AGOTADOS', JSON.stringify(limpia));
  return limpia;
}

/* ── Precios y ofertas ──────────────────────────────────────────────
   El precio de lista vive en products.json (publicado en el sitio). Aquí
   se guardan los CAMBIOS que administración hace desde /tienda/4dm1n/:
   un precio nuevo y, si hay oferta, el «precio antes» (el que la tienda
   muestra tachado). La tienda los aplica encima del catálogo al cargar,
   así que un cambio se ve al instante, sin publicar nada. Cada guardado
   queda anotado en la pestaña «Historial de precios» de esta hoja.
   Guardado: { slug: { p: precio vigente, a: precio antes (o null), t: fecha } } */
var PRECIO_MIN = 0.5;
var PRECIO_MAX = 2000;
var MAX_PRECIOS = 60;
var HOJA_HIST_PRECIOS = 'Historial de precios';
var HIST_PRECIOS_ENCABEZADOS = ['Fecha', 'Producto', 'Slug', 'Precio de lista', 'Antes (publicado)', 'Ahora',
                                'Precio antes de la oferta', 'Descuento', 'Qué se hizo'];

function leerPreciosCrudos() {
  var raw = PropertiesService.getScriptProperties().getProperty('PRECIOS');
  try {
    var o = raw ? JSON.parse(raw) : {};
    return (o && typeof o === 'object' && !(o instanceof Array)) ? o : {};
  } catch (err) { return {}; }
}

/** Lo que ve la tienda: { slug: { precio, antes (o null), t } } */
function preciosPublicos() {
  var crudos = leerPreciosCrudos(), out = {};
  for (var slug in crudos) {
    var c = crudos[slug];
    out[slug] = { precio: c.p, antes: c.a || null, t: c.t || '' };
  }
  return out;
}

function redondear2(n) { return Math.round(n * 100) / 100; }

/** Un número (o texto numérico) dentro del rango de precios, redondeado a centavos; si no, null. */
function precioValido(v) {
  var esNumero = typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d{1,6})?$/.test(v));
  if (!esNumero) return null;
  var n = redondear2(Number(v));
  return (isFinite(n) && n >= PRECIO_MIN && n <= PRECIO_MAX) ? n : null;
}

function hojaHistorialPrecios() {
  var libro = obtenerHoja().getParent();
  var hoja = libro.getSheetByName(HOJA_HIST_PRECIOS);
  if (!hoja) {
    hoja = libro.insertSheet(HOJA_HIST_PRECIOS);
    hoja.appendRow(HIST_PRECIOS_ENCABEZADOS);
    hoja.setFrozenRows(1);
    hoja.getRange(1, 1, 1, HIST_PRECIOS_ENCABEZADOS.length)
        .setFontWeight('bold').setBackground('#d0405b').setFontColor('#ffffff');
    [130, 230, 190, 110, 120, 90, 150, 90, 230].forEach(function (ancho, i) { hoja.setColumnWidth(i + 1, ancho); });
  }
  return hoja;
}

/**
 * Aplica los cambios de precios que manda la pantalla de administración.
 *   cambios: { slug: { precio, antes } | null }   (null = volver al precio de lista)
 *   meta:    { slug: { nombre, lista } }          (solo para anotar el historial)
 * Todo o nada: si un solo dato no es válido no se guarda ninguno.
 */
function guardarPrecios(cambios, meta) {
  if (!cambios || typeof cambios !== 'object' || cambios instanceof Array) return { ok: false, error: 'cambios' };
  var slugs = Object.keys(cambios);
  if (!slugs.length || slugs.length > MAX_PRECIOS) return { ok: false, error: 'cambios' };

  var nuevos = {};
  for (var i = 0; i < slugs.length; i++) {
    var slug = slugs[i], c = cambios[slug];
    if (!/^[a-z0-9][a-z0-9-]{1,58}$/.test(slug)) return { ok: false, error: 'slug', slug: slug };
    if (c === null) { nuevos[slug] = null; continue; }
    if (!c || typeof c !== 'object') return { ok: false, error: 'precio', slug: slug };
    var precio = precioValido(c.precio);
    if (precio === null) return { ok: false, error: 'precio', slug: slug };
    var antes = null;
    if (c.antes !== null && c.antes !== undefined) {
      antes = precioValido(c.antes);
      if (antes === null || antes <= precio) return { ok: false, error: 'antes', slug: slug };
    }
    nuevos[slug] = { p: precio, a: antes };
  }

  var filas = [];
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var actuales = leerPreciosCrudos();
    var ahora = Utilities.formatDate(new Date(), 'America/Caracas', "yyyy-MM-dd'T'HH:mm:ssXXX");
    var fecha = Utilities.formatDate(new Date(), 'America/Caracas', 'yyyy-MM-dd HH:mm');
    for (var s in nuevos) {
      var previo = actuales[s] || null, nuevo = nuevos[s];
      if (nuevo === null && !previo) continue;                                        // ya estaba en el precio de lista
      if (nuevo && previo && previo.p === nuevo.p && (previo.a || null) === nuevo.a) continue;   // sin cambios

      var m = (meta && meta[s] && typeof meta[s] === 'object') ? meta[s] : {};
      var lista = precioValido(m.lista);
      var accion = nuevo === null ? 'Volvió al precio de lista'
                 : nuevo.a ? (previo && previo.a ? 'Cambió la oferta' : 'Puso una oferta')
                 : (previo && previo.a ? 'Quitó la oferta y fijó el precio' : 'Cambió el precio');
      filas.push([fecha, String(m.nombre || s).slice(0, 80), s, lista === null ? '' : lista,
                  previo ? previo.p : (lista === null ? '' : lista),
                  nuevo ? nuevo.p : (lista === null ? 'lista' : lista),
                  nuevo && nuevo.a ? nuevo.a : '',
                  nuevo && nuevo.a ? Math.round((1 - nuevo.p / nuevo.a) * 1000) / 10 + ' %' : '',
                  accion]);
      if (nuevo === null) delete actuales[s];
      else { nuevo.t = ahora; actuales[s] = nuevo; }
    }
    if (Object.keys(actuales).length > MAX_PRECIOS) return { ok: false, error: 'cambios' };
    var props = PropertiesService.getScriptProperties();
    if (Object.keys(actuales).length) props.setProperty('PRECIOS', JSON.stringify(actuales));
    else props.deleteProperty('PRECIOS');
  } finally {
    lock.releaseLock();
  }

  if (filas.length) {
    try {
      var hoja = hojaHistorialPrecios();
      filas.forEach(function (f) { hoja.appendRow(f); });
    } catch (err) { /* el precio ya quedó guardado; si falla la anotación no se deshace */ }
  }
  return { ok: true, precios: preciosPublicos(), cambios: filas.length };
}

/* ── Sorteo SVR × Blua Clinic ──────────────────────────────────────
   La página svr-venezuela.com/blua/ manda cada participación con la
   acción «sorteo-blua». Queda una fila en la pestaña «Sorteo Blua» de
   esta misma hoja, la foto de la factura en Drive y sale un correo a
   SORTEO_CORREOS con la foto adjunta (al responderlo, le contestas al
   participante). Para cerrar la promoción: SORTEO_ABIERTO = false y
   publica una versión nueva; la página deja de aceptar participaciones. */
var SORTEO_CORREOS = 'jmedicalas@jmedicalcorp.com';
var SORTEO_ABIERTO = false;   // promoción cerrada el 16-dic-2026
var SORTEO_HOJA = 'Sorteo Blua';
var SORTEO_CARPETA = 'SVR — Sorteo Blua (facturas)';
var SORTEO_ENCABEZADOS = ['Fecha', 'N.º', 'Nombre y apellido', 'Zona de Caracas', 'Correo', 'Factura', 'Revisión'];

function hojaSorteo() {
  var libro = obtenerHoja().getParent();
  var hoja = libro.getSheetByName(SORTEO_HOJA);
  if (!hoja) {
    hoja = libro.insertSheet(SORTEO_HOJA);
    hoja.appendRow(SORTEO_ENCABEZADOS);
    hoja.setFrozenRows(1);
    hoja.getRange(1, 1, 1, SORTEO_ENCABEZADOS.length)
        .setFontWeight('bold').setBackground('#0b5a72').setFontColor('#ffffff');
    [130, 60, 200, 170, 230, 320, 140].forEach(function (ancho, i) { hoja.setColumnWidth(i + 1, ancho); });
  }
  return hoja;
}

function carpetaSorteo() {
  var it = DriveApp.getFoldersByName(SORTEO_CARPETA);
  return it.hasNext() ? it.next() : DriveApp.createFolder(SORTEO_CARPETA);
}

/** Valida y guarda una participación. Devuelve { ok, numero } o { ok: false, error }. */
function registrarSorteo(d) {
  if (!SORTEO_ABIERTO) return { ok: false, error: 'cerrado' };
  if (d.sitio) return { ok: true, numero: 0 };          // campo trampa lleno: es un robot, no se guarda nada

  var nombre = txt(d.nombre, 80);
  var zona = txt(d.zona, 70);
  var correo = String(d.correo || '').trim().toLowerCase().slice(0, 100);
  if (nombre.split(' ').length < 2) return { ok: false, error: 'nombre' };
  if (!zona) return { ok: false, error: 'zona' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/.test(correo)) return { ok: false, error: 'correo' };
  if (d.acepta !== true) return { ok: false, error: 'acepta' };

  // La factura llega como "data:image/jpeg;base64,XXXX": se comprueba el tipo REAL, no el declarado.
  var f = leerArchivoData(d.factura && d.factura.datos);
  if (!f) return { ok: false, error: 'factura' };
  var bytes = f.bytes, tipo = f.tipo;

  // Frecuencia: a lo más 3 participaciones por correo cada hora y 60 en total cada 10 minutos.
  if (!limitar('sorteo-correo-' + correo, 3, 3600) || !limitar('sorteo-global', 60, 600)) return { ok: false, error: 'limite' };

  // El número se asigna con candado: dos participaciones a la vez no se pisan.
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var hoja = hojaSorteo();
    var numero = Math.max(0, hoja.getLastRow() - 1) + 1;
    var ext = EXT_TIPO[tipo];
    var archivo = carpetaSorteo().createFile(
      Utilities.newBlob(bytes, tipo, 'N' + ('000' + numero).slice(-4) + ' - ' + nombre.replace(/[\\/:*?"<>|']/g, '').slice(0, 40) + '.' + ext));
    var fecha = Utilities.formatDate(new Date(), 'America/Caracas', 'yyyy-MM-dd HH:mm');
    hoja.appendRow([fecha, numero, nombre, zona, correo, archivo.getUrl(), '']);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  avisarSorteo({ numero: numero, nombre: nombre, zona: zona, correo: correo, fecha: fecha, archivo: archivo,
                 urlHoja: hoja.getParent().getUrl() + '#gid=' + hoja.getSheetId() });
  return { ok: true, numero: numero };
}

function avisarSorteo(p) {
  if (!SORTEO_CORREOS) return;
  try {
    var n = ('000' + p.numero).slice(-4);
    MailApp.sendEmail({
      to: SORTEO_CORREOS,
      replyTo: p.correo,
      name: 'SVR × Blua Clinic',
      subject: 'Sorteo SVR × Blua — participación N.º ' + n + ' — ' + p.nombre,
      body:
        'Nueva participación en el sorteo SVR × Blua Clinic\n\n' +
        'N.º:     ' + n + '\n' +
        'Fecha:   ' + p.fecha + '\n' +
        'Nombre:  ' + p.nombre + '\n' +
        'Zona:    ' + p.zona + '\n' +
        'Correo:  ' + p.correo + '\n\n' +
        'La foto de la factura va adjunta. También queda en Drive:\n' + p.archivo.getUrl() + '\n\n' +
        'Todas las participaciones (pestaña «Sorteo Blua»):\n' + p.urlHoja + '\n\n' +
        'Para escribirle al participante, responde este correo.',
      attachments: [p.archivo.getBlob()]
    });
  } catch (err) {
    // Si el correo falla, la participación ya quedó guardada en la hoja.
  }
}

/**
 * Recibe el pedido que manda la tienda, o el cambio de agotados
 * que manda la pantalla de administración.
 */
function doPost(e) {
  try {
    var d = JSON.parse(e.postData.contents);

    // La pantalla de administración comprueba la clave al entrar (por POST: así no queda en la dirección).
    if (d.accion === 'entrar') {
      var est = estadoClave(d.clave);
      return responder(est === 'ok' ? { ok: true, agotados: leerAgotados(), precios: preciosPublicos() }
                                    : { ok: false, error: est === 'bloqueado' ? 'bloqueado' : 'clave' });
    }

    // Cambio de disponibilidad desde la pantalla de administración.
    if (d.accion === 'agotados') {
      if (!claveValida(d.clave)) {
        return responder({ ok: false, error: 'clave' });
      }
      return responder({ ok: true, agotados: guardarAgotados(d.agotados) });
    }

    // La pantalla de administración crea las filas que falten y lee el inventario.
    if (d.accion === 'inventario-leer') {
      if (!claveValida(d.clave)) return responder({ ok: false, error: 'clave' });
      return responder({ ok: true, inventario: inventarioPlano(sembrarInventario(d.productos)) });
    }

    // La pantalla de administración escribe los stocks.
    if (d.accion === 'inventario-guardar') {
      if (!claveValida(d.clave)) return responder({ ok: false, error: 'clave' });
      return responder({ ok: true, inventario: inventarioPlano(guardarInventario(d.cambios || {})) });
    }

    // Precios y ofertas desde la pantalla de administración.
    if (d.accion === 'precios-guardar') {
      if (!claveValida(d.clave)) return responder({ ok: false, error: 'clave' });
      return responder(guardarPrecios(d.cambios, d.meta));
    }

    // Participación en el sorteo SVR × Blua Clinic (página /blua/).
    if (d.accion === 'sorteo-blua') return responder(registrarSorteo(d));

    // Un pedido no trae «accion». Si trae una que no existe (una página
    // vieja pidiendo algo que ya se quitó), se rechaza: no crea una fila.
    if (d.accion) return responder({ ok: false, error: 'accion' });

    // 1) Se valida todo y se recalcula el total ANTES de tocar la hoja, el inventario o Drive.
    var v = prepararPedido(d);
    if (!v.ok) return responder(v);
    var p = v.p;

    // 2) El comprobante es obligatorio y tiene que ser de verdad una imagen o un PDF.
    var archivoComp = leerArchivoData(d.comprobante);
    if (!archivoComp) return responder({ ok: false, error: 'comprobante' });

    // 3) Frecuencia: 5 pedidos por hora por cliente y 40 cada 10 minutos en total.
    var quien = p.cedula.replace(/\D/g, '') + '-' + p.telefono.replace(/\D/g, '');
    if (!limitar('pedido-' + quien, 5, 3600) || !limitar('pedidos-global', 40, 600)) return responder({ ok: false, error: 'limite' });

    var hoja = obtenerHoja();

    // Se descuenta el stock ANTES de escribir la fila, para que el aviso
    // de faltantes quede registrado junto al pedido.
    var desc = descontarStock(p.lineas);
    var avisoStock = (desc.faltantes.length
      ? 'STOCK INSUFICIENTE: ' + desc.faltantes.join(' · ')
      : (desc.error ? 'No se pudo descontar: ' + desc.error : ''));
    if (p.avisos.length) avisoStock = (avisoStock ? avisoStock + ' · ' : '') + p.avisos.join(' · ');

    var comp = guardarComprobante(archivoComp, p.nombre);

    hoja.appendRow([
      Utilities.formatDate(new Date(), 'America/Caracas', 'dd/MM/yyyy, HH:mm:ss'),
      'Nuevo',
      p.nombre,
      p.cedula,
      p.telefono,
      p.entrega,
      p.transporte,
      p.destino,
      p.productos,
      p.unidades,
      p.totalUsd,
      p.tasa,
      p.totalBs,
      '',                         // Notas
      '', '', '',                 // Cupón · Descuento % · Total con descuento (reservadas, ver ENCABEZADOS)
      p.gps,
      (comp && comp.url) || '',
      avisoStock,
      p.fueraDeHorario,
      p.detalle
    ]);

    // Resalta la fila nueva para que salte a la vista.
    var n = hoja.getLastRow();
    hoja.getRange(n, 1, 1, ENCABEZADOS.length).setBackground('#fff4f6');
    hoja.getRange(n, 2).setFontWeight('bold').setFontColor('#d0405b');

    avisarPorCorreo(p, hoja.getParent().getUrl(), (comp && comp.url) ? comp : null);

    return responder({ ok: true, fila: n,
      comprobante: (comp && comp.url) || '',
      comprobanteError: (comp && comp.error) || '' });

  } catch (err) {
    return responder({ ok: false, error: String(err) });
  }
}

/**
 * Al abrir la URL en el navegador confirma que está activo. El enlace de la
 * hoja ya no se muestra aquí (cualquiera puede abrir esta dirección).
 */
function doGet(e) {
  var accion = (e && e.parameter && e.parameter.accion) || '';

  // La tienda pregunta qué productos están agotados y cuánto stock hay.
  if (accion === 'agotados') {
    return responder({ ok: true, agotados: leerAgotados(), inventario: inventarioPublico(), precios: preciosPublicos() });
  }

  // La página del sorteo pregunta si ya puede mandar participaciones
  // (una versión vieja de este archivo las guardaría como pedidos).
  if (accion === 'sorteo-estado') {
    return responder({ ok: true, sorteo: 'blua', abierto: SORTEO_ABIERTO });
  }

  // La pantalla de administración comprueba la clave al entrar.
  if (accion === 'entrar') {
    // Compatibilidad con la pantalla vieja; la nueva entra por POST (la clave no queda en la dirección).
    var est = estadoClave(e.parameter.clave);
    return responder(est === 'ok' ? { ok: true, agotados: leerAgotados(), precios: preciosPublicos() }
                                  : { ok: false, error: est === 'bloqueado' ? 'bloqueado' : 'clave' });
  }

  // Página pública: solo confirma que el receptor está activo (no revela la hoja ni cuántos pedidos hay).
  return ContentService.createTextOutput('Receptor de pedidos SVR activo.').setMimeType(ContentService.MimeType.TEXT);
}

/**
 * Avisa a administración por correo. Deja CORREOS vacío para desactivarlo.
 */
var CORREOS = 'santa.requiz@jmedicalcorp.com';

function avisarPorCorreo(p, urlHoja, comp) {
  if (!CORREOS) return;
  try {
    var cuerpo =
      'Pedido nuevo en la tienda\n\n' +
      'Cliente:    ' + p.nombre + '\n' +
      'Cédula:     ' + p.cedula + '\n' +
      'Teléfono:   ' + p.telefono + '\n\n' +
      'Entrega:    ' + p.entrega + '\n' +
      (p.transporte ? 'Transporte: ' + p.transporte + '\n' : '') +
      'Destino:    ' + p.destino + '\n' +
      (p.gps ? 'Ubicación:  ' + p.gps + '\n' : '') + '\n' +
      'Productos:\n  ' + String(p.productos).split(' | ').join('\n  ') + '\n\n' +
      'Total:      $' + p.totalUsd +
      (p.totalBs ? '  (Bs ' + p.totalBs + ' a tasa ' + p.tasa + ')' : '') + '\n' +
      (p.avisos.length ? '\nOJO: ' + p.avisos.join(' · ') + '\n' : '') +
      (comp ? '\nComprobante de pago adjunto.\n' + comp.url + '\n' :
              '\nNo se pudo guardar el comprobante: pídelo por WhatsApp.\n') + '\n' +
      urlHoja;

    var correo = {
      to: CORREOS,
      subject: 'Pedido nuevo — ' + p.nombre + ' — $' + p.totalUsd +
               (comp ? ' — con comprobante' : ''),
      body: cuerpo
    };
    if (comp) correo.attachments = [comp.archivo.getBlob()];

    MailApp.sendEmail(correo);
  } catch (err) {
    // Si el correo falla, el pedido ya quedó guardado en la hoja.
  }
}

function responder(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Opcional: córrelo a mano desde el editor (botón Ejecutar) para crear
 * la hoja de una vez y ver el enlace en el registro de ejecución.
 */
function crearHojaAhora() {
  var hoja = obtenerHoja();
  Logger.log('Hoja lista: ' + hoja.getParent().getUrl());
}

/**
 * ⚠️ CÓRREME UNA VEZ desde el editor (elige «autorizarPermisos» arriba y
 * dale a Ejecutar) después de pegar esta versión: pide el permiso nuevo para
 * leer el catálogo y la tasa del sitio. Sin él los pedidos siguen entrando,
 * pero con el aviso «TOTAL SIN VERIFICAR».
 */
function autorizarPermisos() {
  var cat = catalogo(), t = tasasDelSitio();
  Logger.log('Catálogo leído: ' + (cat ? Object.keys(cat).length + ' productos' : 'NO SE PUDO LEER'));
  Logger.log('Tasa leída: ' + (t ? t.tasas.join(' / ') : 'NO SE PUDO LEER'));
}

/**
 * ⚠️ CÓRREME UNA VEZ desde el editor (elige «autorizarDrive» arriba y
 * dale a Ejecutar) la primera vez que instales la parte de comprobantes.
 *
 * Google no pide el permiso de Drive al reimplementar, solo al ejecutar.
 * Sin ese permiso los comprobantes no se guardan y el pedido llega sin
 * la imagen. Esto crea la carpeta y un archivo de prueba que puedes
 * borrar; con eso el permiso queda dado para siempre.
 */
function autorizarDrive() {
  var carpeta = carpetaComprobantes();
  var prueba = carpeta.createFile(
    Utilities.newBlob('Permiso de Drive concedido. Puedes borrar este archivo.',
                      'text/plain', 'prueba-permiso.txt'));
  Logger.log('✅ Listo. Carpeta: ' + carpeta.getUrl());
  Logger.log('Archivo de prueba (puedes borrarlo): ' + prueba.getUrl());
  return carpeta.getUrl();
}


/* ══════════════════════════════════════════════════════════════════════
 *  INFORME SEMANAL DE VENTAS (cada viernes, por correo)
 * ══════════════════════════════════════════════════════════════════════
 *
 * Cada viernes a las 6:00 pm (hora de Caracas) manda un correo con:
 *   1. Los números de la semana (vendido, pedidos, unidades, ticket promedio)
 *      comparados con la semana anterior.
 *   2. Todo lo que se vendió en la semana, producto por producto.
 *   3. La lista de pedidos de la semana (sin datos de clientes).
 *   4. La tendencia de las últimas 8 semanas.
 *   5. La contabilidad mes a mes: vendido, base sin IVA, IVA y bolívares.
 *
 * «Semana» = de un viernes 6:00 pm al siguiente viernes 6:00 pm. Un pedido
 * que entra el viernes después de las 6 cuenta en la semana siguiente.
 *
 * Se calcula con la hoja de pedidos de la tienda, así que SOLO incluye las
 * ventas de la página web (las de WhatsApp no pasan por la hoja). Se dejan
 * fuera los pedidos de prueba, los anteriores a la reapertura de la tienda
 * y los que en la columna «Estado» digan cancelado/anulado.
 *
 * CÓMO ACTIVARLO (una sola vez, después de pegar este archivo):
 *   · Elige «vistaPreviaInforme» arriba y dale a Ejecutar: te manda el
 *     informe SOLO a ti (el dueño del script), para que lo veas antes.
 *   · Elige «instalarInformeSemanal» y dale a Ejecutar: acepta el permiso
 *     nuevo («ver y administrar tus activadores») y queda programado.
 *   · Para quitarlo: «desinstalarInformeSemanal».
 * No hace falta crear una implementación nueva: los activadores usan
 * el código guardado.
 */
var INFORME_CORREOS = 'daniel.cabral@jmedicalcorp.com';   // varios: sepáralos con coma
var INFORME_HORA = 18;                  // cierre semanal: viernes 6:00 pm
var INFORME_SEMANAS = 8;                // semanas que se muestran en la tendencia
var INFORME_MESES = 12;                 // meses que se muestran en la contabilidad
var INFORME_DESDE = Date.UTC(2026, 10, 4);  // tienda reabierta el 4-nov-2026: lo anterior fueron pruebas
var INFORME_IVA = 0.16;                 // los precios de la tienda ya incluyen el 16 % de IVA
var CARACAS_MS = -4 * 3600 * 1000;      // Caracas = UTC−4 todo el año (sin horario de verano)
var DIA_MS = 24 * 3600 * 1000;
var DIAS_ES = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
var MESES_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
var MESES_CORTO = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/* ── Fechas (todo en «hora de Caracas tratada como UTC», sin zonas) ──── */

/** Fecha de la hoja → milisegundos en hora de Caracas, o null si no se entiende. */
function informeFecha(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.getTime() + CARACAS_MS;
  var m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?\s*m\.?)?)?/i.exec(String(v || ''));
  if (!m) return null;
  var d = +m[1], mes = +m[2], h = m[4] ? +m[4] : 0;
  if (mes < 1 || mes > 12 || d < 1 || d > 31) return null;
  if (m[7]) { var pm = m[7].toLowerCase() === 'p'; if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  return Date.UTC(+m[3], mes - 1, d, h, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0);
}

/** Último viernes a las INFORME_HORA que ya pasó (el cierre de la semana). */
function informeCierre(ahoraLocal) {
  var d = new Date(ahoraLocal);
  var c = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), INFORME_HORA, 0, 0);
  c -= ((d.getUTCDay() - 5 + 7) % 7) * DIA_MS;
  if (c > ahoraLocal) c -= 7 * DIA_MS;
  return c;
}

function informeDiaCorto(ms) { var d = new Date(ms); return DIAS_ES[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + MESES_CORTO[d.getUTCMonth()]; }
function informeMesClave(ms) { var d = new Date(ms); return d.getUTCFullYear() * 100 + d.getUTCMonth(); }
function informeMesNombre(clave) { var m = clave % 100; return MESES_ES[m].charAt(0).toUpperCase() + MESES_ES[m].slice(1) + ' ' + Math.floor(clave / 100); }

/* ── Formato de números (1.234,56) ───────────────────────────────────── */

function informeDinero(n, sinSigno) {
  var s = (Math.round((n || 0) * 100) / 100).toFixed(2).split('.');
  s[0] = s[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (sinSigno ? '' : '$') + s[0] + ',' + s[1];
}
function informeEntero(n) { return String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }
function informePct(n) { return (Math.round(n * 10) / 10).toFixed(1).replace('.', ',') + ' %'; }

/** «▲ 12,3 %» / «▼ 4,0 %» / «= igual» / «nuevo» (sin dato anterior). Devuelve {texto, color}. */
function informeCambio(ahora, antes) {
  if (!antes) return { texto: ahora ? 'sin semana anterior para comparar' : '—', color: '#777777' };
  var p = (ahora - antes) / antes * 100;
  if (Math.abs(p) < 0.05) return { texto: '= igual', color: '#777777' };
  return { texto: (p > 0 ? '▲ ' : '▼ ') + informePct(Math.abs(p)), color: p > 0 ? '#2e8b57' : '#c0392b' };
}

/* ── Lectura de pedidos ─────────────────────────────────────────────── */

function informeCatalogo() {
  return leerDelSitio('products.json', 'CATALOGO_INFORME', 600, function (j) {
    var out = {}, n = 0;
    ((j && j.productos) || []).forEach(function (p) {
      if (p && p.sku && precioValido(p.precio) !== null) {
        out[String(p.sku)] = { nombre: String(p.nombre || ''), presentacion: String(p.presentacion || ''),
                               linea: String(p.linea || 'Otros'), precio: precioValido(p.precio) };
        n++;
      }
    });
    return n ? out : null;
  }) || {};
}

/**
 * Lee la hoja de pedidos y devuelve solo los pedidos reales, con su fecha
 * ya convertida: [{ t, entrega, productos, unidades, total, bs }]
 */
function informeLeerPedidos(valores) {
  if (!valores) valores = obtenerHoja().getDataRange().getValues();
  if (valores.length < 2) return [];
  var cab = valores[0].map(String);
  function col(nombre) { return cab.indexOf(nombre); }
  var iF = col('Fecha'), iE = col('Estado'), iN = col('Nombre y apellido'), iEn = col('Entrega'), iP = col('Productos'),
      iU = col('Unidades'), iT = col('Total USD'), iB = col('Total Bs'), iD = col('Total con descuento'),
      iDet = cab.findIndex(function (c) { return c.indexOf('Detalle de precios') === 0; });
  var out = [];
  for (var i = 1; i < valores.length; i++) {
    var f = valores[i];
    var t = informeFecha(f[iF]);
    if (t === null || t < INFORME_DESDE) continue;
    if (/prueba|borrar|\btest\b/i.test(String(f[iN] || ''))) continue;
    if (/cancel|anulad/i.test(String(f[iE] || ''))) continue;
    var total = Number(f[iD]) > 0 ? Number(f[iD]) : Number(f[iT]);
    if (!isFinite(total) || total <= 0) continue;
    out.push({ t: t, entrega: String(f[iEn] || ''), productos: String(f[iP] || ''),
               unidades: Number(f[iU]) || 0, total: redondear2(total), bs: Number(f[iB]) || 0,
               detalle: iDet >= 0 ? String(f[iDet] || '') : '' });
  }
  out.sort(function (a, b) { return a.t - b.t; });
  return out;
}

/**
 * Reparte el total del pedido entre sus productos. La hoja no guarda el
 * precio de cada línea, así que se estima con el precio de lista de cada
 * producto (descontando la oferta que quedó anotada en el texto) y se
 * ajusta para que la suma dé EXACTAMENTE el total que pagó el cliente.
 * (Esto solo pasa con los pedidos anteriores al informe.)
 * Devuelve [{ clave, nombre, linea, cant, monto }]
 */
function informeLineas(pedido, cat) {
  // Pedidos nuevos: la hoja guarda el precio exacto de cada línea (SKU:cantidad:precio;…).
  if (pedido.detalle) {
    var exactas = [];
    pedido.detalle.split(';').forEach(function (d) {
      var m = /^([^:]+):(\d+):([\d.]+)$/.exec(d);
      if (!m) return;
      var c = cat[m[1]];
      exactas.push({ clave: m[1], cant: +m[2], monto: redondear2(+m[2] * +m[3]),
                     nombre: c ? c.nombre + ' ' + c.presentacion : m[1], linea: c ? c.linea : 'Otros' });
    });
    if (exactas.length) return exactas;
  }
  var partes = pedido.productos.split(' | '), lineas = [], suma = 0;
  partes.forEach(function (txtLinea) {
    var m = /^\s*(\d+)\s*[×x]\s*(\S+)\s*(.*)$/.exec(txtLinea);
    if (!m) return;
    var cant = +m[1], sku = m[2], resto = m[3];
    var oferta = /\(oferta -(\d+)%\)/.exec(resto);
    var c = cat[sku];
    var peso = cant * (c ? c.precio : 1) * (oferta ? 1 - (+oferta[1]) / 100 : 1);
    suma += peso;
    lineas.push({ clave: sku, cant: cant, peso: peso,
                  nombre: c ? c.nombre + ' ' + c.presentacion : resto.replace(/\s*\(oferta[^)]*\)/, '').trim(),
                  linea: c ? c.linea : 'Otros', monto: 0 });
  });
  if (!lineas.length || suma <= 0) return [];
  var acum = 0;
  lineas.forEach(function (l, i) {
    l.monto = (i === lineas.length - 1) ? redondear2(pedido.total - acum) : redondear2(pedido.total * l.peso / suma);
    acum += l.monto;
  });
  return lineas;
}

/** Suma los pedidos entre desde (incluido) y hasta (excluido). */
function informeResumen(pedidos, desde, hasta, cat) {
  var r = { pedidos: 0, unidades: 0, total: 0, bs: 0, base: 0, productos: {}, lista: [] };
  pedidos.forEach(function (p) {
    if (p.t < desde || p.t >= hasta) return;
    r.pedidos++; r.unidades += p.unidades; r.total += p.total; r.bs += p.bs;
    r.base += redondear2(p.total / (1 + INFORME_IVA));   // el IVA se separa pedido por pedido, como en una factura
    r.lista.push(p);
    informeLineas(p, cat).forEach(function (l) {
      var x = r.productos[l.clave] || (r.productos[l.clave] = { nombre: l.nombre, linea: l.linea, u: 0, m: 0 });
      x.u += l.cant; x.m += l.monto;
    });
  });
  r.total = redondear2(r.total); r.bs = redondear2(r.bs); r.base = redondear2(r.base);
  r.ticket = r.pedidos ? redondear2(r.total / r.pedidos) : 0;
  r.ranking = Object.keys(r.productos).map(function (k) { return r.productos[k]; })
    .sort(function (a, b) { return b.m - a.m || b.u - a.u; });
  return r;
}

/** Todo el informe en números, listo para dibujar. */
function informeCalcular(pedidos, cat, ahoraLocal) {
  var cierre = informeCierre(ahoraLocal);
  var semanas = [];
  for (var k = 0; k < INFORME_SEMANAS; k++) {
    var fin = cierre - k * 7 * DIA_MS, ini = fin - 7 * DIA_MS;
    if (k > 1 && fin <= INFORME_DESDE) break;   // no se muestran semanas anteriores a la reapertura de la tienda
    var r = informeResumen(pedidos, ini, fin, cat);
    r.ini = ini; r.fin = fin; semanas.push(r);
  }
  // Meses: todos los que tienen pedidos hasta el cierre (los más recientes primero).
  var claves = {};
  pedidos.forEach(function (p) { if (p.t < cierre) claves[informeMesClave(p.t)] = true; });
  var orden = Object.keys(claves).map(Number).sort(function (a, b) { return b - a; }).slice(0, INFORME_MESES);
  var meses = orden.map(function (clave) {
    var y = Math.floor(clave / 100), m = clave % 100;
    var ini = Date.UTC(y, m, 1), fin = Math.min(Date.UTC(y, m + 1, 1), cierre);
    var r = informeResumen(pedidos, ini, fin, cat);
    r.clave = clave; r.enCurso = Date.UTC(y, m + 1, 1) > cierre;
    r.iva = redondear2(r.total - r.base);
    r.estrella = r.ranking.slice().sort(function (a, b) { return b.u - a.u || b.m - a.m; })[0] || null;
    return r;
  });
  return { cierre: cierre, semanas: semanas, semana: semanas[0], anterior: semanas[1], meses: meses };
}

/* ── Dibujo del correo ──────────────────────────────────────────────── */

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function informeHtml(info, urlHoja) {
  var S = info.semana, A = info.anterior;
  var th = 'padding:8px 10px;background:#1a1a1a;color:#ffffff;font-size:12px;text-align:right;font-weight:bold;';
  var td = 'padding:8px 10px;border-bottom:1px solid #eee;font-size:13px;text-align:right;color:#1a1a1a;';
  var izq = 'text-align:left;';
  function h2(t) { return '<h2 style="font-family:Georgia,serif;font-size:19px;margin:30px 0 4px;color:#1a1a1a;">' + t + '</h2>'; }
  function nota(t) { return '<p style="margin:0 0 10px;font-size:12px;color:#777777;">' + t + '</p>'; }
  function tabla(cabeceras, filas, izqCols) {
    izqCols = izqCols || [0];   // columnas de texto: alineadas a la izquierda; las de números, a la derecha
    var h = '<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;"><tr>' +
      cabeceras.map(function (c, i) { return '<th style="' + th + (izqCols.indexOf(i) >= 0 ? izq : '') + '">' + c + '</th>'; }).join('') + '</tr>';
    filas.forEach(function (f) {
      h += '<tr>' + f.celdas.map(function (c, i) {
        return '<td style="' + td + (izqCols.indexOf(i) >= 0 ? izq : '') + (f.negrita ? 'font-weight:bold;background:#f3efe9;' : '') + '">' + c + '</td>';
      }).join('') + '</tr>';
    });
    return h + '</table>';
  }
  function tarjeta(titulo, valor, cambio) {
    return '<td style="width:25%;padding:0 4px;vertical-align:top;"><div style="background:#faf8f5;border:1px solid #eee;border-radius:10px;padding:12px;">' +
      '<div style="font-size:11px;color:#777777;">' + titulo + '</div>' +
      '<div style="font-family:Georgia,serif;font-size:21px;font-weight:bold;color:#1a1a1a;margin:4px 0;">' + valor + '</div>' +
      '<div style="font-size:11px;color:' + cambio.color + ';">' + cambio.texto + '</div></div></td>';
  }

  var h = '<div style="background:#f3efe9;padding:20px 0;font-family:Arial,Helvetica,sans-serif;">' +
    '<div style="max-width:680px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px;">';
  h += '<div style="font-size:12px;letter-spacing:2px;color:#fb637e;font-weight:bold;">SVR VENEZUELA · TIENDA ONLINE</div>' +
       '<h1 style="font-family:Georgia,serif;font-size:27px;margin:6px 0 4px;color:#1a1a1a;">Informe semanal de ventas</h1>' +
       '<p style="margin:0;font-size:13px;color:#555555;">Semana del <b>' + informeDiaCorto(S.ini) + '</b> (6:00 pm) al <b>' + informeDiaCorto(S.fin) + '</b> (6:00 pm)</p>';

  // 1. Números de la semana
  h += h2('La semana en 4 números') + nota('Debajo de cada número: cómo va frente a la semana anterior.');
  h += '<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:separate;"><tr>' +
    tarjeta('Vendido', informeDinero(S.total), informeCambio(S.total, A.total)) +
    tarjeta('Pedidos', String(S.pedidos), informeCambio(S.pedidos, A.pedidos)) +
    tarjeta('Unidades', String(S.unidades), informeCambio(S.unidades, A.unidades)) +
    tarjeta('Ticket promedio', informeDinero(S.ticket), informeCambio(S.ticket, A.ticket)) + '</tr></table>';

  // 2. Lo que se vendió
  h += h2('Todo lo que se vendió esta semana');
  if (!S.pedidos) {
    h += '<p style="font-size:14px;color:#555555;">Esta semana no entraron pedidos por la página web.</p>';
  } else {
    h += nota('Del que más dinero dejó al que menos. El monto es lo realmente cobrado (con ofertas), IVA incluido.');
    var filas = S.ranking.map(function (x) {
      return { celdas: [esc(x.nombre), esc(x.linea), String(x.u), informeDinero(x.m), informePct(x.m / S.total * 100)] };
    });
    filas.push({ negrita: true, celdas: ['Total', '', String(S.unidades), informeDinero(S.total), '100,0 %'] });
    h += tabla(['Producto', 'Línea', 'Uds.', 'Monto', '% del total'], filas, [0, 1]);

    // 3. Pedidos
    h += h2('Los pedidos de la semana');
    h += nota('Sin nombres ni datos de clientes.');
    h += tabla(['Día', 'Entrega', 'Productos', 'Total'], S.lista.map(function (p) {
      var cat = informeLineas(p, info.cat || {});
      var texto = cat.length ? cat.map(function (l) { return l.cant + ' × ' + l.nombre.replace(/\s+\d+\s*ML$/i, ''); }).join(', ') : p.unidades + ' uds.';
      return { celdas: [informeDiaCorto(p.t), esc(/gratis/i.test(p.entrega) ? 'Delivery Caracas' : 'Envío nacional'), esc(texto), informeDinero(p.total)] };
    }), [0, 1, 2]);
  }

  // 4. Tendencia de semanas
  var max = 0;
  info.semanas.forEach(function (w) { if (w.total > max) max = w.total; });
  h += h2('Tendencia: las últimas ' + info.semanas.length + ' semanas');
  var ult4 = info.semanas.slice(1, 5), prom = ult4.length ? ult4.reduce(function (a, w) { return a + w.total; }, 0) / ult4.length : 0;
  var lectura = !prom ? '' : (S.total > prom * 1.05 ? 'Esta semana vendió <b>más</b> que el promedio de las 4 anteriores (' + informeDinero(prom) + ').'
    : (S.total < prom * 0.95 ? 'Esta semana vendió <b>menos</b> que el promedio de las 4 anteriores (' + informeDinero(prom) + ').'
    : 'Esta semana va <b>en línea</b> con el promedio de las 4 anteriores (' + informeDinero(prom) + ').'));
  h += '<p style="margin:0 0 10px;font-size:13px;color:#1a1a1a;">' + lectura + '</p>';
  h += '<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;">';
  info.semanas.forEach(function (w, i) {
    var ancho = max ? Math.max(w.total ? 2 : 0, Math.round(w.total / max * 100)) : 0;
    h += '<tr><td style="padding:5px 8px 5px 0;font-size:12px;color:#555555;width:118px;white-space:nowrap;' + (i === 0 ? 'font-weight:bold;color:#1a1a1a;' : '') + '">' + informeDiaCorto(w.fin).replace(/^\S+ /, '') + (i === 0 ? ' (esta)' : '') + '</td>' +
      '<td style="padding:5px 0;"><div style="background:' + (i === 0 ? '#fb637e' : '#d9d3cb') + ';height:16px;width:' + ancho + '%;border-radius:3px;"></div></td>' +
      '<td style="padding:5px 0 5px 8px;font-size:12px;color:#1a1a1a;white-space:nowrap;text-align:right;width:140px;">' + informeDinero(w.total) + ' · ' + w.pedidos + (w.pedidos === 1 ? ' pedido' : ' pedidos') + '</td></tr>';
  });
  h += '</table>' + nota('Cada fila es la semana que termina ese viernes.');

  // 5. Contabilidad mes a mes
  h += h2('Contabilidad mes a mes');
  h += nota('Meses completos del calendario. El mes en curso suma hasta el cierre de este viernes.');
  h += tabla(['Mes', 'Pedidos', 'Unidades', 'Vendido', 'Ticket prom.', 'Frente al mes anterior'], info.meses.map(function (m, i) {
    var ant = info.meses[i + 1];
    var c = ant && !m.enCurso ? informeCambio(m.total, ant.total) : { texto: m.enCurso ? 'mes en curso' : '—', color: '#777777' };
    return { celdas: [esc(informeMesNombre(m.clave)), String(m.pedidos), String(m.unidades), '<b>' + informeDinero(m.total) + '</b>',
                      informeDinero(m.ticket), '<span style="color:' + c.color + ';">' + c.texto + '</span>'] };
  }));
  h += '<p style="margin:16px 0 6px;font-size:13px;font-weight:bold;color:#1a1a1a;">Para contabilidad</p>' +
       nota('Los precios de la tienda ya incluyen el IVA del 16 %: aquí se separa del total. Bolívares = suma de lo cobrado a la tasa BCV de cada pedido.');
  var tot = { total: 0, base: 0, iva: 0, bs: 0 };
  var filasC = info.meses.map(function (m) {
    tot.total += m.total; tot.base += m.base; tot.iva += m.iva; tot.bs += m.bs;
    return { celdas: [esc(informeMesNombre(m.clave)), informeDinero(m.total), informeDinero(m.base), informeDinero(m.iva), 'Bs ' + informeDinero(m.bs, true)] };
  });
  filasC.push({ negrita: true, celdas: ['Total', informeDinero(tot.total), informeDinero(tot.base), informeDinero(tot.iva), 'Bs ' + informeDinero(tot.bs, true)] });
  h += tabla(['Mes', 'Total cobrado (con IVA)', 'Base sin IVA', 'IVA 16 %', 'Cobrado en Bs'], filasC);

  // Producto estrella por mes
  h += '<p style="margin:16px 0 6px;font-size:13px;font-weight:bold;color:#1a1a1a;">Lo más vendido de cada mes</p>';
  h += tabla(['Mes', 'Producto', 'Uds.', 'Monto'], info.meses.filter(function (m) { return m.estrella; }).map(function (m) {
    return { celdas: [esc(informeMesNombre(m.clave)), esc(m.estrella.nombre), String(m.estrella.u), informeDinero(m.estrella.m)] };
  }), [0, 1]);

  h += '<p style="margin:26px 0 0;font-size:11px;color:#999999;line-height:1.5;">Solo ventas de la página web (las de WhatsApp no pasan por la hoja de pedidos). ' +
       'No incluye pedidos de prueba ni cancelados. El monto por producto se calcula con los precios de lista y las ofertas anotadas en cada pedido, ajustado para que cuadre con el total cobrado. ' +
       'Hoja de pedidos: <a href="' + esc(urlHoja || '') + '" style="color:#fb637e;">abrir</a>.</p>';
  h += '</div></div>';
  return h;
}

function informeTexto(info) {
  var S = info.semana, A = info.anterior;
  var t = 'SVR Venezuela · Informe semanal de ventas\n' +
    'Semana del ' + informeDiaCorto(S.ini) + ' (6 pm) al ' + informeDiaCorto(S.fin) + ' (6 pm)\n\n' +
    'Vendido: ' + informeDinero(S.total) + ' (semana anterior ' + informeDinero(A.total) + ')\n' +
    'Pedidos: ' + S.pedidos + ' · Unidades: ' + S.unidades + ' · Ticket promedio: ' + informeDinero(S.ticket) + '\n\n';
  if (S.ranking.length) {
    t += 'Lo que se vendió:\n' + S.ranking.map(function (x) { return '  · ' + x.nombre + ': ' + x.u + ' uds. · ' + informeDinero(x.m); }).join('\n') + '\n\n';
  }
  t += 'Mes a mes:\n' + info.meses.map(function (m) {
    return '  · ' + informeMesNombre(m.clave) + (m.enCurso ? ' (en curso)' : '') + ': ' + informeDinero(m.total) + ' en ' + m.pedidos + ' pedidos';
  }).join('\n') + '\n\nAbre este correo en un lector con HTML para ver las tablas completas.';
  return t;
}

/* ── Envío y programación ───────────────────────────────────────────── */

/** Arma el informe con los datos de hoy. */
function informeConstruir(ahoraLocal) {
  var cat = informeCatalogo();
  var pedidos = informeLeerPedidos();
  var info = informeCalcular(pedidos, cat, ahoraLocal);
  info.cat = cat;
  return info;
}

function informeEnviar(destino, esPrueba) {
  var info = informeConstruir(Date.now() + CARACAS_MS);
  var S = info.semana;
  var asunto = (esPrueba ? '[VISTA PREVIA] ' : '') + 'SVR Venezuela · Informe semanal de ventas · ' +
    informeDiaCorto(S.ini).replace(/^\S+ /, '') + ' – ' + informeDiaCorto(S.fin).replace(/^\S+ /, '') + ' ' + new Date(S.fin).getUTCFullYear() +
    ' · ' + informeDinero(S.total);
  var urlHoja = '';
  try { urlHoja = obtenerHoja().getParent().getUrl(); } catch (e) { /* sin enlace */ }
  MailApp.sendEmail({
    to: destino, subject: asunto, name: 'SVR Venezuela · Tienda online',
    body: informeTexto(info), htmlBody: informeHtml(info, urlHoja)
  });
  return info;
}

/** Lo ejecuta el activador cada viernes. */
function enviarInformeSemanal() {
  var props = PropertiesService.getScriptProperties();
  var cierre = informeCierre(Date.now() + CARACAS_MS);
  if (props.getProperty('INFORME_ULTIMO') === String(cierre)) return;   // ya se mandó esta semana
  try {
    informeEnviar(INFORME_CORREOS, false);
    props.setProperty('INFORME_ULTIMO', String(cierre));
  } catch (err) {
    // Si falla, avisa al dueño del script en vez de quedarse callado.
    try {
      MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'FALLÓ el informe semanal de SVR Venezuela',
        'No se pudo mandar el informe de esta semana.\n\nError: ' + String(err) + '\n\nSe puede reenviar a mano ejecutando «enviarInformeSemanal» en el editor del script.');
    } catch (e2) { /* nada más que hacer */ }
  }
}

/** Para probar: manda el informe SOLO al dueño del script, sin tocar el control de «ya enviado». */
function vistaPreviaInforme() {
  var yo = Session.getEffectiveUser().getEmail();
  informeEnviar(yo, true);
  Logger.log('Vista previa enviada a ' + yo);
}

/** Córrelo UNA vez: programa el envío de cada viernes a las 6 pm (hora de Caracas). */
function instalarInformeSemanal() {
  desinstalarInformeSemanal();
  ScriptApp.newTrigger('enviarInformeSemanal').timeBased()
    .onWeekDay(ScriptApp.WeekDay.FRIDAY).atHour(INFORME_HORA).inTimezone('America/Caracas').create();
  Logger.log('✅ Informe programado: cada viernes entre las 6:00 y las 7:00 pm (Caracas) a ' + INFORME_CORREOS);
}

function desinstalarInformeSemanal() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'enviarInformeSemanal') ScriptApp.deleteTrigger(t);
  });
}
