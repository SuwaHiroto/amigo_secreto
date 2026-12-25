const assert = require('assert');
const { crearAsignacionesCifradas, generarEmparejamiento } = require('../logic/sorteo');
const { descifrarReceptor, hashPar } = require('../logic/crypto');

const SECRET_KEY_PRUEBA = 'clave-secreta-de-pruebas-amigo-secreto-2026';
const TOTAL_SORTEOS = 100;

console.log('==============================================================');
console.log(`🧪 Ejecutando suite de pruebas (${TOTAL_SORTEOS} sorteos consecutivos)`);
console.log('==============================================================');

// 1. Fixture independiente de 15 participantes en 3 familias de 5 (sin depender de ediciones del usuario)
const participantes = [];
['Familia A', 'Familia B', 'Familia C'].forEach((familia, idxFam) => {
  for (let n = 1; n <= 5; n++) {
    const num = idxFam * 5 + n;
    participantes.push({
      id: `p${num}`,
      nombre: `Participante ${num} (${familia})`,
      familia_id: familia,
      telefono: `519000000${String(num).padStart(2, '0')}`
    });
  }
});
const mapaParticipantes = new Map(participantes.map((p) => [p.id, p]));

assert.strictEqual(participantes.length, 15, 'Se esperaban 15 participantes en el fixture de prueba');
const conteoFamilias = new Map();
for (const p of participantes) {
  conteoFamilias.set(p.familia_id, (conteoFamilias.get(p.familia_id) || 0) + 1);
}
assert.strictEqual(conteoFamilias.size, 3, 'Se esperaban 3 familias en el fixture de prueba');
for (const [fam, cant] of conteoFamilias.entries()) {
  assert.strictEqual(cant, 5, `Se esperaban 5 integrantes en ${fam}`);
}
console.log('✔ Fixture verificado: 15 participantes en 3 familias de 5.');

// 2. Ejecutar 100 sorteos seguidos donde cada sorteo pasa a ser el historial del año anterior del siguiente
let paresAnioAnterior = [];
let paresAnterioresTexto = new Set(); // Solo en memoria de prueba para doble verificación independiente
let paresInvertidosPermitidosObservados = 0;

const inicioMs = Date.now();

for (let i = 1; i <= TOTAL_SORTEOS; i++) {
  const asignaciones = crearAsignacionesCifradas(participantes, paresAnioAnterior, SECRET_KEY_PRUEBA);

  assert.strictEqual(
    asignaciones.length,
    participantes.length,
    `Sorteo #${i}: número incorrecto de asignaciones`
  );

  const emisoresVistos = new Set();
  const receptoresVistos = new Set();
  const tokensVistos = new Set();
  const nuevosHashes = [];
  const nuevosParesTexto = new Set();

  for (const asig of asignaciones) {
    // Verificar unicidad de tokens y cifrado sin spoilers
    assert.ok(asig.token && asig.token.length >= 32, `Sorteo #${i}: token demasiado corto`);
    assert.ok(!tokensVistos.has(asig.token), `Sorteo #${i}: token duplicado`);
    tokensVistos.add(asig.token);

    const emisor = mapaParticipantes.get(asig.participante_id);
    assert.ok(emisor, `Sorteo #${i}: emisor inexistente`);

    // Descifrar receptor y verificar que el cifrado no contenga texto plano
    const receptorId = descifrarReceptor(asig.receptor_cifrado, SECRET_KEY_PRUEBA);
    const receptor = mapaParticipantes.get(receptorId);
    assert.ok(receptor, `Sorteo #${i}: receptor descifrado inexistente`);
    assert.ok(
      !asig.receptor_cifrado.includes(receptor.nombre),
      `Sorteo #${i}: receptor_cifrado expone el nombre en texto plano`
    );

    // Regla 4: todos regalan y reciben exactamente una vez
    assert.ok(!emisoresVistos.has(emisor.id), `Sorteo #${i}: ${emisor.nombre} regala más de una vez`);
    assert.ok(!receptoresVistos.has(receptor.id), `Sorteo #${i}: ${receptor.nombre} recibe más de una vez`);
    emisoresVistos.add(emisor.id);
    receptoresVistos.add(receptor.id);

    // Regla 2: nadie se regala a sí mismo ni a alguien de su misma familia
    assert.notStrictEqual(emisor.id, receptor.id, `Sorteo #${i}: auto-regalo detectado`);
    assert.notStrictEqual(
      emisor.familia_id,
      receptor.familia_id,
      `Sorteo #${i}: violación de regla de familia (${emisor.nombre} -> ${receptor.nombre}, ambos en ${emisor.familia_id})`
    );

    // Regla 3: no repetir el par A -> B del año anterior
    const claveDirecta = `${emisor.id}->${receptor.id}`;
    const claveInversa = `${receptor.id}->${emisor.id}`;
    assert.ok(
      !paresAnterioresTexto.has(claveDirecta),
      `Sorteo #${i}: se repitió el par del año anterior (${emisor.nombre} -> ${receptor.nombre})`
    );

    if (paresAnterioresTexto.has(claveInversa)) {
      paresInvertidosPermitidosObservados++;
    }

    // Verificar que el hash del historial no expone nombres ni IDs
    const firma = hashPar(emisor.id, receptor.id, SECRET_KEY_PRUEBA);
    assert.ok(!firma.includes(emisor.nombre) && !firma.includes(receptor.nombre));
    nuevosHashes.push(firma);
    nuevosParesTexto.add(claveDirecta);
  }

  assert.strictEqual(emisoresVistos.size, participantes.length);
  assert.strictEqual(receptoresVistos.size, participantes.length);

  // El sorteo actual pasa a ser el año anterior para la siguiente iteración
  paresAnioAnterior = nuevosHashes;
  paresAnterioresTexto = nuevosParesTexto;
}

const duracionMs = Date.now() - inicioMs;
console.log(`✔ ${TOTAL_SORTEOS}/${TOTAL_SORTEOS} sorteos consecutivos superados sin errores (${duracionMs} ms).`);
console.log(`  ↳ Regla de familia respetada: 100%`);
console.log(`  ↳ Regla de no repetir par A -> B del año anterior respetada: 100%`);
console.log(`  ↳ Pares inversos (B -> A cuando antes fue A -> B) observados y permitidos: ${paresInvertidosPermitidosObservados}`);

// 3. Prueba explícita de direccionalidad (A -> B prohibido, B -> A SÍ permitido)
{
  // 2 familias de 2 personas: si el año pasado fue:
  // a1 -> b1, a2 -> b2, b1 -> a2, b2 -> a1
  // entonces la ÚNICA solución válida este año incluye b1 -> a1 (inverso de a1 -> b1) y b2 -> a2 (inverso de a2 -> b2)
  const miniGrupo = [
    { id: 'a1', nombre: 'A1', familia_id: 'FamA' },
    { id: 'a2', nombre: 'A2', familia_id: 'FamA' },
    { id: 'b1', nombre: 'B1', familia_id: 'FamB' },
    { id: 'b2', nombre: 'B2', familia_id: 'FamB' }
  ];
  const historialForzado = [
    hashPar('a1', 'b1', SECRET_KEY_PRUEBA),
    hashPar('a2', 'b2', SECRET_KEY_PRUEBA),
    hashPar('b1', 'a2', SECRET_KEY_PRUEBA),
    hashPar('b2', 'a1', SECRET_KEY_PRUEBA)
  ];

  const resultado = generarEmparejamiento(miniGrupo, historialForzado, SECRET_KEY_PRUEBA);
  assert.strictEqual(resultado.get('a1'), 'b2', 'a1 debe regalar a b2 (a1->b1 estaba prohibido)');
  assert.strictEqual(resultado.get('a2'), 'b1', 'a2 debe regalar a b1 (a2->b2 estaba prohibido)');
  assert.strictEqual(resultado.get('b1'), 'a1', 'b1 -> a1 DEBE estar permitido aunque antes fuera a1 -> b1');
  assert.strictEqual(resultado.get('b2'), 'a2', 'b2 -> a2 DEBE estar permitido aunque antes fuera a2 -> b2');
  console.log('✔ Prueba de direccionalidad (A -> B bloqueado, B -> A permitido) superada.');
}

// 4. Prueba de rechazo ante configuración matemáticamente imposible (>50% en una sola familia)
{
  const grupoImposible = [
    { id: '1', nombre: 'P1', familia_id: 'FamGrande' },
    { id: '2', nombre: 'P2', familia_id: 'FamGrande' },
    { id: '3', nombre: 'P3', familia_id: 'FamGrande' },
    { id: '4', nombre: 'P4', familia_id: 'FamPequena' }
  ];

  assert.throws(
    () => generarEmparejamiento(grupoImposible, [], SECRET_KEY_PRUEBA),
    /más de la mitad/i,
    'Debía rechazar un grupo donde una familia supera el 50%'
  );
  console.log('✔ Prueba de detección de configuración imposible superada.');
}

console.log('==============================================================');
console.log('✅ TODAS LAS PRUEBAS PASARON EXITOSAMENTE');
console.log('==============================================================');
