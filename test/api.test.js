const fs = require('fs');
const path = require('path');
const assert = require('assert');

// Usar un archivo temporal aislado para no tocar data/db.json ni data/db.prueba.json
const TEMP_DB_REL = `data/db.test.${process.pid}.tmp.json`;
const TEMP_DB_ABS = path.resolve(__dirname, '..', TEMP_DB_REL);
process.env.DB_PATH = TEMP_DB_REL;

const participantesFixture = [];
['Familia A', 'Familia B', 'Familia C'].forEach((familia, idxFam) => {
  for (let n = 1; n <= 5; n++) {
    const num = idxFam * 5 + n;
    participantesFixture.push({
      id: `p${num}`,
      nombre: `Persona ${num}`,
      familia_id: familia,
      telefono: `519000000${String(num).padStart(2, '0')}`
    });
  }
});

fs.writeFileSync(
  TEMP_DB_ABS,
  JSON.stringify(
    {
      anio_actual: 2026,
      sorteo_realizado: false,
      fecha_sorteo: null,
      participantes: participantesFixture,
      asignaciones: [],
      pares_anio_anterior: []
    },
    null,
    2
  ),
  'utf8'
);

const { obtenerRutaDB } = require('../logic/db');
const { app } = require('../server');
const { renderizarPlantilla } = require('../logic/whatsapp');
const {
  calcularDiasRestantes,
  calcularProximoEnvio,
  evaluarEstadoRecordatorio
} = require('../logic/recordatorios');

assert.strictEqual(
  obtenerRutaDB(),
  TEMP_DB_ABS,
  'obtenerRutaDB() debe resolver DB_PATH desde .env/entorno'
);

function limpiarTempDB() {
  try {
    if (fs.existsSync(TEMP_DB_ABS)) fs.unlinkSync(TEMP_DB_ABS);
  } catch (_) {}
}

async function ejecutarPruebasAPI() {
  console.log('');
  console.log('==============================================================');
  console.log('🔒 Ejecutando pruebas de API y privacidad (Admin Ciego)');
  console.log('==============================================================');

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const pin = process.env.ADMIN_PIN;

  try {
    // 1. Rutas admin bloqueadas sin PIN
    let r = await fetch(`${base}/api/admin/estado`);
    assert.strictEqual(r.status, 401, 'Debe rechazar acceso admin sin PIN');

    // 2. Login con PIN válido
    r = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin })
    });
    assert.strictEqual(r.status, 200, 'Login con ADMIN_PIN válido debe responder 200');

    // 3. Ejecutar sorteo
    r = await fetch(`${base}/api/admin/sorteo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-pin': pin },
      body: JSON.stringify({ anio_actual: 2026 })
    });
    const sorteoRes = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(sorteoRes.total_asignaciones, 15);
    assert.ok(!JSON.stringify(sorteoRes).includes('receptor'), 'POST /api/admin/sorteo no debe exponer receptores');

    // 4. Admin ciego: /api/admin/estado nunca expone quién regala a quién
    r = await fetch(`${base}/api/admin/estado`, { headers: { 'x-admin-pin': pin } });
    const estado = await r.json();
    assert.strictEqual(estado.participantes.length, 15);
    const estadoJson = JSON.stringify(estado);
    assert.ok(!estadoJson.includes('receptor_cifrado'), 'Admin API no debe devolver receptor_cifrado');
    assert.ok(!estadoJson.includes('receptor_id'), 'Admin API no debe devolver receptor_id');
    assert.ok(!estadoJson.includes('"amigo_secreto":'), 'Admin API no debe devolver propiedad amigo_secreto');
    assert.ok(
      estado.participantes.every(
        (p) => p.estado === 'Pendiente' && p.enlace_personal.includes('/ver.html?token=')
      )
    );
    console.log('✔ Garantía de Admin Ciego verificada en /api/admin/*.');

    // 5. Verificar cifrado AES-256-GCM en el archivo JSON configurado por DB_PATH
    const rawDb = JSON.parse(fs.readFileSync(TEMP_DB_ABS, 'utf8'));
    assert.strictEqual(rawDb.asignaciones.length, 15);
    assert.ok(rawDb.asignaciones.every((a) => a.receptor_cifrado.split(':').length === 3));

    // 6. GET /api/ver/:token no revela aún el amigo secreto
    const p0 = estado.participantes[0];
    r = await fetch(`${base}/api/ver/${p0.token}`);
    const info = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(info.visto, false);
    assert.strictEqual(info.amigo_secreto, undefined);

    // 7. POST /api/ver/:token/revelar descifra, verifica familia distinta y marca visto: true
    r = await fetch(`${base}/api/ver/${p0.token}/revelar`, { method: 'POST' });
    const revelado = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(revelado.visto, true);
    assert.notStrictEqual(revelado.amigo_secreto.familia_id, p0.familia_id);

    // 8. Admin ve el estado actualizado a Visto
    r = await fetch(`${base}/api/admin/estado`, { headers: { 'x-admin-pin': pin } });
    const estado2 = await r.json();
    const p0Despues = estado2.participantes.find((p) => p.id === p0.id);
    assert.strictEqual(p0Despues.estado, 'Visto');
    console.log('✔ Flujo de revelación (/ver.html + descifrado + estado Visto) verificado.');

    // 9. Segundo sorteo archiva el anterior en pares_anio_anterior (HMACs opacos)
    r = await fetch(`${base}/api/admin/sorteo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-pin': pin },
      body: JSON.stringify({ guardar_historial_anterior: true })
    });
    const sorteo2 = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(sorteo2.historial_anterior_count, 15);
    assert.strictEqual(sorteo2.anio_actual, 2027);
    console.log('✔ Archivado automático de pares_anio_anterior cifrado/HMAC verificado.');

    // 10. CRUD participante
    r = await fetch(`${base}/api/admin/participantes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-pin': pin },
      body: JSON.stringify({
        nombre: 'Prueba Temporal',
        familia_id: 'Familia A',
        telefono: '+57 300 999 8888'
      })
    });
    assert.strictEqual(r.status, 201);
    const creado = await r.json();
    assert.strictEqual(creado.participante.telefono, '573009998888');

    r = await fetch(`${base}/api/admin/participantes/${creado.participante.id}`, {
      method: 'DELETE',
      headers: { 'x-admin-pin': pin }
    });
    assert.strictEqual(r.status, 200);
    console.log('✔ CRUD de participantes verificado.');

    // 11. Rutas WhatsApp protegidas por PIN y Admin Ciego
    r = await fetch(`${base}/api/admin/whatsapp/estado`);
    assert.strictEqual(r.status, 401, 'WhatsApp estado debe exigir PIN');

    r = await fetch(`${base}/api/admin/whatsapp/estado`, { headers: { 'x-admin-pin': pin } });
    assert.strictEqual(r.status, 200);
    const waEstado = await r.json();
    assert.strictEqual(waEstado.estado, 'desconectado');
    assert.ok(waEstado.plantilla_defecto.includes('{amigo_secreto}'));

    r = await fetch(`${base}/api/admin/whatsapp/enviar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-pin': pin },
      body: JSON.stringify({ auto_borrar: true })
    });
    assert.strictEqual(r.status, 400, 'Enviar sin WhatsApp conectado debe responder 400');

    const msgRender = renderizarPlantilla('Hola {nombre}, regalas a {amigo_secreto} ({familia_amigo})', {
      nombre: 'Carlos',
      amigo_secreto: 'Andrea',
      familia_amigo: 'Familia B'
    });
    assert.strictEqual(msgRender, 'Hola Carlos, regalas a Andrea (Familia B)');
    console.log('✔ Rutas y plantilla de WhatsApp (Admin Ciego) verificadas.');

    // 12. Healthcheck (UptimeRobot / Render)
    r = await fetch(`${base}/health`);
    assert.strictEqual(r.status, 200);
    const health = await r.json();
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.almacenamiento, 'json_local');

    // 13. Recordatorios programados (15 días) + lógica de calendario
    r = await fetch(`${base}/api/admin/recordatorios`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-admin-pin': pin },
      body: JSON.stringify({
        activo: true,
        fecha_intercambio: '2027-12-24',
        frecuencia_dias: 15,
        hora_envio: '10:00',
        auto_borrar: true
      })
    });
    assert.strictEqual(r.status, 200);
    const recRes = await r.json();
    assert.strictEqual(recRes.recordatorios.activo, true);
    assert.strictEqual(recRes.recordatorios.frecuencia_dias, 15);
    assert.ok(recRes.recordatorios.proximo_envio, 'Debe calcular proximo_envio');

    // Verificar cálculo puro de 15 días y vencimiento
    const baseFecha = new Date('2026-11-01T10:00:00');
    const proximo15 = calcularProximoEnvio({ frecuenciaDias: 15, horaEnvio: '10:00', desdeFecha: baseFecha });
    const diffDias = Math.round((new Date(proximo15) - baseFecha) / (24 * 60 * 60 * 1000));
    assert.strictEqual(diffDias, 15, 'Debe programar exactamente 15 días después');

    const evalAntes = evaluarEstadoRecordatorio(
      { activo: true, fecha_intercambio: '2026-12-24', proximo_envio: proximo15 },
      true,
      new Date('2026-11-10T10:00:00')
    );
    assert.strictEqual(evalAntes.debeEnviar, false);

    const evalDespues = evaluarEstadoRecordatorio(
      { activo: true, fecha_intercambio: '2026-12-24', proximo_envio: proximo15 },
      true,
      new Date('2026-11-16T10:05:00')
    );
    assert.strictEqual(evalDespues.debeEnviar, true);

    const evalPasado = evaluarEstadoRecordatorio(
      { activo: true, fecha_intercambio: '2026-12-24', proximo_envio: proximo15 },
      true,
      new Date('2026-12-26T10:00:00')
    );
    assert.strictEqual(evalPasado.debeEnviar, false);
    assert.strictEqual(evalPasado.desactivar, true);
    assert.ok(calcularDiasRestantes('2026-12-24', new Date('2026-12-09T12:00:00')) === 15);
    console.log('✔ Healthcheck (/health) y motor de recordatorios cada 15 días verificados.');

    // 14. Páginas estáticas accesibles
    for (const pagina of ['/index.html', '/ver.html', '/admin.html']) {
      r = await fetch(`${base}${pagina}`);
      assert.strictEqual(r.status, 200, `No se pudo servir ${pagina}`);
    }
    console.log('✔ Vistas HTML (/index.html, /ver.html, /admin.html) servidas correctamente.');
    console.log('==============================================================');
    console.log('✅ PRUEBAS DE API Y PRIVACIDAD SUPERADAS');
    console.log('==============================================================');
  } finally {
    server.close();
    limpiarTempDB();
  }
}

ejecutarPruebasAPI().catch((err) => {
  limpiarTempDB();
  console.error('❌ Error en pruebas de API:', err);
  process.exit(1);
});
