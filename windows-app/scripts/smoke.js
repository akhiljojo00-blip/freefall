'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync, execSync } = require('node:child_process');
const WebSocket = require('ws');

const { BrainManager, resolveBrainCommand, resolvePythonExecutable } = require('../dist/main/brainManager');
const { FreefallWsClient } = require('../dist/main/wsClient');
const {
  WindowsRunner,
  ACTION_SPEED_DELAY_MS,
  ACTION_SPEED_GLIDE_MS,
  normalizeVirtualDeskCoord
} = require('../dist/main/windowsRunner');
const { redactSecrets, LogRingBuffer } = require('../dist/main/logRedactor');
const { classifyProviderError } = require('../dist/main/errorClassifier');
const { extractTransientStatus, getFallbackModel } = require('../dist/main/modelFallback');
const {
  mapFramePointToOverlay,
  parseOverlayActionFromLine
} = require('../dist/main/overlayWindow');
const {
  CAPTURE_QUALITY_PRESETS,
  frameSignature,
  shouldSendFrame
} = require('../dist/main/screenCapture');
const {
  MEDIA_HEADER_BYTES,
  MEDIA_KIND_SCREEN_FRAME,
  MEDIA_KIND_AUDIO_IN,
  MEDIA_KIND_VOICE_OUT,
  buildEnvelope,
  encodeMediaFrame,
  decodeMediaFrame
} = require('../dist/main/protocol');

const HOST = '127.0.0.1';
const PORT = Number.parseInt(process.env.FREEFALL_SMOKE_PORT || '8765', 10);
const PROTOCOL_PATH = path.resolve(__dirname, '..', '..', 'protocol', 'freefall-protocol.v1.json');

function isPortOpen(host, port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port });
    const t = setTimeout(() => {
      s.destroy();
      resolve(false);
    }, 300);
    s.once('connect', () => {
      clearTimeout(t);
      s.destroy();
      resolve(true);
    });
    s.once('error', () => {
      clearTimeout(t);
      s.destroy();
      resolve(false);
    });
  });
}

// ---------------------------------------------------------------------------
// Pure-Node JSON Schema validator tailored to protocol/freefall-protocol.v1.json
// ---------------------------------------------------------------------------
function resolveSchemaRef(rootSchema, ref) {
  if (!ref.startsWith('#/')) {
    throw new Error(`Unsupported $ref: ${ref}`);
  }
  const parts = ref.slice(2).split('/');
  let cur = rootSchema;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !(part in cur)) {
      throw new Error(`Unresolved $ref ${ref}`);
    }
    cur = cur[part];
  }
  return cur;
}

function matchesJsonType(value, expectedType) {
  if (expectedType === 'null') return value === null;
  if (expectedType === 'boolean') return typeof value === 'boolean';
  if (expectedType === 'string') return typeof value === 'string';
  if (expectedType === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expectedType === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expectedType === 'array') return Array.isArray(value);
  if (expectedType === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return false;
}

function validateAgainstSchema(value, schema, rootSchema, ptr = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') {
    return errors;
  }

  if (schema.$ref) {
    const target = resolveSchemaRef(rootSchema, schema.$ref);
    errors.push(...validateAgainstSchema(value, target, rootSchema, ptr));
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesJsonType(value, t))) {
      errors.push(`${ptr}: expected type ${allowed.join('|')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
      return errors;
    }
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${ptr}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }

  if (schema.enum !== undefined && !schema.enum.some((e) => Object.is(e, value))) {
    errors.push(`${ptr}: value ${JSON.stringify(value)} not in enum [${schema.enum.join(', ')}]`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${ptr}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${ptr}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push(`${ptr}: string "${value}" does not match pattern ${schema.pattern}`);
      }
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${ptr}: ${value} < minimum ${schema.minimum}`);
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      errors.push(`${ptr}: ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${ptr}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${ptr}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${ptr}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateAgainstSchema(value[i], schema.items, rootSchema, `${ptr}[${i}]`));
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) {
      errors.push(`${ptr}: object has ${keys.length} properties > maxProperties ${schema.maxProperties}`);
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey)) {
          errors.push(`${ptr}: missing required property "${reqKey}"`);
        }
      }
    }
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        errors.push(...validateAgainstSchema(v, props[k], rootSchema, `${ptr}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${ptr}: additional property "${k}" is not allowed`);
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (let i = 0; i < schema.allOf.length; i++) {
      errors.push(...validateAgainstSchema(value, schema.allOf[i], rootSchema, ptr));
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      if (validateAgainstSchema(value, branch, rootSchema, ptr).length === 0) {
        matches++;
      }
    }
    if (matches !== 1) {
      errors.push(`${ptr}: expected exactly 1 oneOf match, got ${matches}`);
    }
  }

  if (schema.if) {
    const ifOk = validateAgainstSchema(value, schema.if, rootSchema, ptr).length === 0;
    if (ifOk && schema.then) {
      errors.push(...validateAgainstSchema(value, schema.then, rootSchema, ptr));
    } else if (!ifOk && schema.else) {
      errors.push(...validateAgainstSchema(value, schema.else, rootSchema, ptr));
    }
  }

  return errors;
}

function assertValidEnvelope(protocolSchema, envelopeObj, label) {
  const errs = validateAgainstSchema(envelopeObj, protocolSchema, protocolSchema);
  assert.equal(
    errs.length,
    0,
    `Schema validation failed for ${label}: ${errs.join('; ')}`
  );
}

function assertInvalidEnvelope(protocolSchema, envelopeObj, label) {
  const errs = validateAgainstSchema(envelopeObj, protocolSchema, protocolSchema);
  assert.ok(errs.length > 0, `Expected schema validation failure for ${label}, but it passed`);
}

function testProtocolAndSchema(protocolSchema) {
  // 1. Validate undefined stripping + all 10 outbound envelope types against freefall-protocol.v1.json
  const nonce = 'a'.repeat(48);
  const fakeToken = '0123456789abcdef'.repeat(4);
  const appProof = crypto.createHmac('sha256', fakeToken).update(`freefall owner app\n${nonce}`).digest('hex');

  const validSamples = [
    [
      'session.create',
      {
        client: 'Freefall.windows-app/0.3',
        displays: [{ id: 1, width_pt: 1920, height_pt: 1080, scale: 1, origin: [0, 0] }],
        modes: ['dry-run', 'guide', 'drive'],
        mode: 'drive',
        input_backend: 'sendinput',
        target_app: undefined,
        capabilities: ['live', 'voice.out'],
        drive_consent: true,
        capture: 'screen',
        confirmations: true,
        platform: 'windows',
        owner_nonce: nonce,
        owner_proof: appProof
      }
    ],
    ['input.text.append', { text: 'hello world', replay: undefined }],
    ['input.audio.end', {}],
    [
      'computer.command.results',
      {
        results: [
          { cmd_id: '0001', ok: true, at: 1.25, error: undefined, observed: { via: 'hid-events' } },
          { cmd_id: '0002', ok: false, at: 2.5, error: 'Command execution failed' }
        ]
      }
    ],
    ['computer.input.nack', { scope: 'escape', cmd_ids: [], released: [] }],
    ['confirm.reply', { confirm_id: '0004', approved: false }],
    [
      'client.state',
      {
        held: [],
        frontmost_app: null,
        pointer: { x: 640, y: 360 },
        drive_consent: true
      }
    ],
    [
      'media.frame.meta',
      {
        seq: 1,
        width: 1920,
        height: 1080,
        display: 1,
        scale: 1,
        changed_rect: [],
        captured: 0.5
      }
    ],
    ['live.start', { speak: true, provider: undefined }],
    ['live.stop', {}]
  ];

  for (const [type, payload] of validSamples) {
    const serialized = buildEnvelope(type, payload);
    const parsed = JSON.parse(serialized);
    assertValidEnvelope(protocolSchema, parsed, type);
  }

  // Negative schema assertions (prove additionalProperties: false, enum, pattern, required are enforced)
  assertInvalidEnvelope(
    protocolSchema,
    { type: 'input.text.append', data: { text: 'hi', unexpected_extra: true } },
    'extra property in input.text.append'
  );
  assertInvalidEnvelope(
    protocolSchema,
    { type: 'session.create', data: { mode: 'drive', modes: ['drive'], owner_proof: 'badhex' } },
    'invalid owner_proof pattern'
  );
  assertInvalidEnvelope(
    protocolSchema,
    { type: 'computer.input.nack', data: { scope: 'invalid-scope', cmd_ids: [], released: [] } },
    'invalid enum scope'
  );
  assertInvalidEnvelope(
    protocolSchema,
    { type: 'input.audio.end', data: { stray: 1 } },
    'extra property in Empty'
  );
  assertInvalidEnvelope(
    protocolSchema,
    { type: 'confirm.reply', data: { confirm_id: 'c1' } },
    'missing required approved in confirm.reply'
  );

  // 2. Test >BdI binary header codec for all 3 media kinds (1, 2, 3)
  const pcmSampleCount = 1200; // 50 ms at 24 kHz mono
  const pcmPayload = Buffer.alloc(pcmSampleCount * 2);
  pcmPayload.writeInt16LE(1234, 0);
  pcmPayload.writeInt16LE(-1234, 2);

  for (const [kind, payload] of [
    [MEDIA_KIND_SCREEN_FRAME, Buffer.from([1, 2, 3, 4, 5, 6])],
    [MEDIA_KIND_AUDIO_IN, pcmPayload],
    [MEDIA_KIND_VOICE_OUT, pcmPayload]
  ]) {
    const ts = 12.345;
    const seq = 42;
    const encoded = encodeMediaFrame(kind, ts, seq, payload);
    assert.equal(encoded.length, MEDIA_HEADER_BYTES + payload.length);
    const decoded = decodeMediaFrame(encoded);
    assert.equal(decoded.kind, kind);
    assert.ok(Math.abs(decoded.ts - ts) < 1e-9);
    assert.equal(decoded.seq, seq);
    assert.deepEqual(decoded.payload, payload);
    if (kind === MEDIA_KIND_AUDIO_IN || kind === MEDIA_KIND_VOICE_OUT) {
      assert.equal(decoded.payload.length % 2, 0, 'PCM16 payload must be even byte length');
      assert.equal(decoded.payload.readInt16LE(0), 1234);
      assert.equal(decoded.payload.readInt16LE(2), -1234);
    }
  }

  console.log('[smoke] Pure-Node JSON schema (10 outbound envelopes + negatives) & >BdI codec (kinds 1, 2, 3) passed');
}

// ---------------------------------------------------------------------------
// Wire-level FreefallWsClient outbound schema check against a local mock WS
// ---------------------------------------------------------------------------
async function testWsClientWireEnvelopes(protocolSchema) {
  const capturedText = [];
  const capturedBinary = [];
  const ownerToken = 'fedcba9876543210'.repeat(4);

  const wss = new WebSocket.WebSocketServer({ host: HOST, port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const port = wss.address().port;

  let serverSocket = null;
  wss.on('connection', (socket) => {
    serverSocket = socket;
    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        capturedBinary.push(decodeMediaFrame(Buffer.from(raw)));
        return;
      }
      const msg = JSON.parse(raw.toString('utf8'));
      capturedText.push(msg);
      assertValidEnvelope(protocolSchema, msg, `wire:${msg.type}`);

      if (msg.type === 'session.create') {
        const proof = crypto
          .createHmac('sha256', ownerToken)
          .update(`freefall owner brain\n${msg.data.owner_nonce}`)
          .digest('hex');
        socket.send(
          JSON.stringify({
            type: 'session.created',
            id: 'srv_1',
            session: 's_wire',
            ts: 0.01,
            data: {
              session: 's_wire',
              brain: 'mock/0.1',
              provider: 'fake:demo',
              decider: 'local',
              stt: 'off',
              owner_proof: proof
            }
          })
        );
      }
    });
  });

  const client = new FreefallWsClient({
    onVerified: () => {},
    onLabel: () => {},
    onSay: () => {},
    onTaskUpdated: () => {},
    onCommands: () => {},
    onConfirmRequest: () => {},
    onLiveState: () => {},
    onLiveTranscript: () => {},
    onLiveActivity: () => {},
    onVoiceOut: () => {},
    onError: () => {},
    onClose: () => {},
    onExecuteCommand: async (cmd) => {
      if (cmd.cmd_id === 'c_fail') {
        return { ok: false, error: '   ' }; // verify wsClient fills non-empty error string
      }
      return { ok: true, observed: { via: 'hid-events' } };
    }
  });

  try {
    await client.connect({
      url: `ws://${HOST}:${port}/v1/session`,
      ownerToken,
      mode: 'drive',
      allowDrive: true,
      displays: [{ id: 1, width_pt: 1920, height_pt: 1080, scale: 1, origin: [0, 0] }]
    });

    client.sendScreenFrame({
      jpeg: TINY_JPEG,
      width: 1920,
      height: 1080,
      displayId: 1,
      scale: 1,
      capturedAt: client.now()
    });
    client.sendAudioIn(Buffer.alloc(2400));
    client.sendText('hello wire');
    client.sendAudioEnd();
    client.sendLiveStart({ speak: true });
    client.sendLiveStop();
    client.sendClientState({ held: [], frontmost_app: null, pointer: { x: 10, y: 20 }, drive_consent: true });
    client.sendConfirmReply('conf_1', false);
    client.sendInputNack('escape');

    // Trigger computer.commands -> computer.command.results
    serverSocket.send(
      JSON.stringify({
        type: 'computer.commands',
        id: 'srv_2',
        session: 's_wire',
        ts: 0.2,
        data: {
          cmds: [
            { cmd_id: 'c_ok', line: 'wait 10' },
            { cmd_id: 'c_fail', line: 'click 1 1' }
          ]
        }
      })
    );

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (capturedText.some((m) => m.type === 'computer.command.results')) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const expectedTypes = [
      'session.create',
      'media.frame.meta',
      'input.text.append',
      'input.audio.end',
      'live.start',
      'live.stop',
      'client.state',
      'confirm.reply',
      'computer.input.nack',
      'computer.command.results'
    ];
    for (const t of expectedTypes) {
      assert.ok(capturedText.some((m) => m.type === t), `Expected FreefallWsClient to emit ${t}`);
    }

    const resMsg = capturedText.find((m) => m.type === 'computer.command.results');
    assert.equal(resMsg.data.results.length, 2);
    assert.equal(resMsg.data.results[0].ok, true);
    assert.equal(resMsg.data.results[1].ok, false);
    assert.ok(
      typeof resMsg.data.results[1].error === 'string' && resMsg.data.results[1].error.length > 0,
      'Failed CommandResult must include non-empty error string'
    );

    assert.equal(capturedBinary.length, 2);
    assert.equal(capturedBinary[0].kind, MEDIA_KIND_SCREEN_FRAME);
    assert.equal(capturedBinary[1].kind, MEDIA_KIND_AUDIO_IN);
    console.log('[smoke] FreefallWsClient wire-level outbound schema & >BdI framing verified');
  } finally {
    client.close();
    await new Promise((resolve) => wss.close(resolve));
  }
}

// ---------------------------------------------------------------------------
// redactSecrets() & LogRingBuffer verification
// ---------------------------------------------------------------------------
function testRedactSecrets() {
  const ownerTok = 'deadbeefcafebabe'.repeat(4);
  const sample = [
    'openrouter key sk-or-v1-1234567890abcdef1234',
    'hf token hf_AbCdEfGhIjKlMnOpQrSt',
    'gemini key AIzaSyD-1234567890_ABCDEFGHIJKLM',
    'vercel key vck_1234567890abcdef123456',
    'auth header Authorization: Bearer mySecretJwtToken123',
    'url cred http://alice:superpass123@127.0.0.1:11434/v1?api_key=abc123xyz&ok=1',
    `FREEFALL_OWNER_TOKEN=${ownerTok}`
  ].join(' | ');

  const redacted = redactSecrets(sample, [ownerTok]);
  assert.ok(!redacted.includes('sk-or-v1-'), 'sk- token leaked');
  assert.ok(!redacted.includes('hf_AbCdEf'), 'hf_ token leaked');
  assert.ok(!redacted.includes('AIzaSyD'), 'AIza token leaked');
  assert.ok(!redacted.includes('vck_123456'), 'vck_ token leaked');
  assert.ok(!redacted.includes('mySecretJwtToken123'), 'Bearer token leaked');
  assert.ok(!redacted.includes('superpass123'), 'URL password leaked');
  assert.ok(!redacted.includes('abc123xyz'), 'URL query api_key leaked');
  assert.ok(!redacted.includes(ownerTok), 'FREEFALL_OWNER_TOKEN leaked');
  assert.ok(redacted.includes('[redacted]'), 'Expected [redacted] marker');

  // Verify harmless Windows paths and model names are NOT corrupted
  const harmless = 'Spawning C:\\Users\\demo\\freefall.exe --stt whisper:small --port 8765';
  assert.equal(redactSecrets(harmless, [ownerTok]), harmless);

  const ring = new LogRingBuffer(5);
  ring.addSecret(ownerTok);
  ring.push(`line with ${ownerTok}`);
  assert.ok(!ring.tail(5)[0].includes(ownerTok), 'LogRingBuffer did not redact added secret');

  console.log('[smoke] redactSecrets() & LogRingBuffer verification passed');
}

// ---------------------------------------------------------------------------
// WindowsRunner verification: probe, DPI scaling, abort() -> resetAbort()
// ---------------------------------------------------------------------------
async function testWindowsRunner() {
  const runnerLogs = [];
  const runner = new WindowsRunner((line) => runnerLogs.push(line));

  try {
    // 1. wait 50 probe()
    const probeRes = await runner.probe();
    assert.equal(probeRes.ok, true, `WindowsRunner probe failed: ${probeRes.error}`);
    assert.equal(probeRes.observed.via, 'hid-events');
    assert.equal(probeRes.observed.events, 1);
    assert.equal(runner.isRunning(), true, 'WindowsRunner worker should be running after probe');

    // 2. High-DPI physical pixel execution (1280x720 logical vs 1920x1080 physical @ 150% DPI)
    const dpiExec = await runner.execute('wait 50', {
      width: 1280,
      height: 720,
      physWidth: 1920,
      physHeight: 1080,
      originX: 1920,
      originY: 0,
      scale: 1.5,
      display: 2
    });
    assert.equal(dpiExec.ok, true, `WindowsRunner high-DPI wait failed: ${dpiExec.error}`);
    assert.equal(dpiExec.observed.events, 1);

    // Verify Freefall's Python Mapping + DisplayGeometry at 150% DPI (phys_width != width, scale=1.0)
    const py = resolvePythonExecutable();
    const pyCheck = execFileSync(
      py,
      [
        '-B',
        '-c',
        [
          'import json',
          'from freefall.types import DisplayGeometry, Frame',
          'from freefall.act.mapping import Mapping',
          'd = DisplayGeometry(2, 1920.0, 0.0, 1920.0, 1080.0, 1.0)',
          'f = Frame(b"", 1280, 720, 0.0, changed=True, display=d)',
          'm = Mapping.for_frame(f)',
          'gx, gy = m.to_global(639.5, 359.5)',
          'print(json.dumps({"scale": d.scale, "gx": gx, "gy": gy}))'
        ].join('; ')
      ],
      { encoding: 'utf8', windowsHide: true }
    ).trim();
    const mapped = JSON.parse(pyCheck);
    assert.equal(mapped.scale, 1.0, 'DisplayGeometry scale must be 1.0 for physical pixels');
    assert.equal(mapped.gx, 2880.0, 'Expected physical X center = 1920 + 960 = 2880.0');
    assert.equal(mapped.gy, 540.0, 'Expected physical Y center = 540.0');

    // 3. abort() -> resetAbort() recovery
    runner.abort();
    assert.equal(runner.isAborted(), true);
    const abortedRes = await runner.execute('wait 50', {
      width: 1920,
      height: 1080,
      physWidth: 1920,
      physHeight: 1080,
      originX: 0,
      originY: 0,
      scale: 1,
      display: 1
    });
    assert.equal(abortedRes.ok, false, 'Expected execute() while aborted to return ok: false');
    assert.match(abortedRes.error || '', /Aborted/i);

    runner.resetAbort();
    assert.equal(runner.isAborted(), false);
    const recoveredRes = await runner.probe();
    assert.equal(recoveredRes.ok, true, `Expected probe() after resetAbort() to succeed: ${recoveredRes.error}`);
    assert.equal(recoveredRes.observed.events, 1);

    // 4. UIA getFocus() graceful probe (never throws even if uiautomation is absent)
    const focusRes = await runner.getFocus();
    if (focusRes !== null) {
      assert.equal(typeof focusRes.at, 'number');
      assert.ok(
        focusRes.windowTitle === null || typeof focusRes.windowTitle === 'string',
        'windowTitle must be string or null'
      );
      assert.ok(
        focusRes.controlName === null || typeof focusRes.controlName === 'string',
        'controlName must be string or null'
      );
      assert.ok(
        focusRes.controlType === null || typeof focusRes.controlType === 'string',
        'controlType must be string or null'
      );
    }

    console.log('[smoke] WindowsRunner probe, 150% DPI DisplayGeometry mapping, UIA getFocus(), & abort->resetAbort recovery passed');
  } finally {
    await runner.stop();
    assert.equal(runner.isRunning(), false, 'WindowsRunner worker should stop cleanly');
  }
}

// Valid 16x16 JPEG generated by Pillow for dry-run screen frame testing
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDxiiiiqA//2Q==',
  'base64'
);

function getWindowsStrayPids() {
  if (process.platform !== 'win32') return [];
  const out = execSync(
    'powershell -NoProfile -Command "$ff = @(Get-Process -Name freefall -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id); $py = @(Get-CimInstance Win32_Process -Filter \\"Name = \'python.exe\'\\" | Where-Object { $_.CommandLine -match \'freefall\\.(cli|act\\.windows)\' -or $_.CommandLine -match \'WindowsBackend\' } | Select-Object -ExpandProperty ProcessId); @($ff + $py) -join \',\'"',
    { encoding: 'utf8' }
  ).trim();
  return out ? out.split(',').filter(Boolean) : [];
}

async function run() {
  const protocolSchema = JSON.parse(fs.readFileSync(PROTOCOL_PATH, 'utf8'));

  testProtocolAndSchema(protocolSchema);
  await testWsClientWireEnvelopes(protocolSchema);
  testRedactSecrets();
  await testWindowsRunner();

  // Phase 1: Frame dedupe, capture/speed presets, 402/429/401 classifier, and --stt-language validation
  const bufA = Buffer.alloc(1024, 0x11);
  const bufB = Buffer.alloc(1024, 0x22);
  const sigA = frameSignature(bufA);
  const sigB = frameSignature(bufB);
  assert.equal(shouldSendFrame(null, sigA, 0, 1000), true, 'First frame must always send');
  assert.equal(shouldSendFrame(sigA, sigA, 1000, 2000, 4000), false, 'Identical frame within heartbeat must skip');
  assert.equal(shouldSendFrame(sigA, sigA, 1000, 5000, 4000), true, 'Identical frame at heartbeat must send');
  assert.equal(shouldSendFrame(sigA, sigB, 1000, 1500, 4000), true, 'Changed frame must send immediately');
  assert.equal(CAPTURE_QUALITY_PRESETS.fast.maxEdge, 960);
  assert.equal(CAPTURE_QUALITY_PRESETS.balanced.maxEdge, 1280);
  assert.equal(CAPTURE_QUALITY_PRESETS.sharp.maxEdge, 1920);
  assert.ok(ACTION_SPEED_DELAY_MS.watch > ACTION_SPEED_DELAY_MS.balanced);
  assert.equal(ACTION_SPEED_DELAY_MS.fast, 0);

  const err402 = classifyProviderError('error', 'HTTP 402: insufficient credits');
  assert.equal(err402.action?.kind, 'open-models');
  assert.match(err402.message, /credit|budget/i);
  const err429 = classifyProviderError('error', 'HTTP 429 rate limit exceeded');
  assert.equal(err429.action?.kind, 'open-models');
  const err401 = classifyProviderError('missing_key', 'No API key');
  assert.equal(err401.action?.kind, 'open-models');

  const cmdWithLang = resolveBrainCommand({
    host: HOST,
    port: PORT,
    demoMode: false,
    provider: 'gemini:gemini-3.8-flash',
    stt: 'whisper:small',
    sttLanguage: 'hi'
  });
  assert.ok(cmdWithLang.args.includes('--stt-language') && cmdWithLang.args.includes('hi'));
  assert.throws(() =>
    resolveBrainCommand({
      host: HOST,
      port: PORT,
      demoMode: false,
      sttLanguage: '--evil'
    })
  );
  console.log('[smoke] Phase 1 frame dedupe, presets, 402/429/401 classifier, & --stt-language checks passed');

  // Phase 2: Overlay coordinate/DPI mapping, command parser, built assets, and settings contract
  const overlayPt = mapFramePointToOverlay(640, 360, {
    frameWidth: 1280,
    frameHeight: 720,
    displayWidth: 1920,
    displayHeight: 1080,
    originX: 0,
    originY: 0
  });
  assert.deepEqual(overlayPt, { x: 960, y: 540 }, 'Expected center point to map cleanly to 1920x1080 overlay');

  const clampedPt = mapFramePointToOverlay(-50, 9999, {
    frameWidth: 1280,
    frameHeight: 720,
    displayWidth: 1920,
    displayHeight: 1080,
    originX: 0,
    originY: 0
  });
  assert.deepEqual(clampedPt, { x: 0, y: 1080 }, 'Out-of-bounds points must clamp to display bounds');

  const parsedClick = parseOverlayActionFromLine(
    'click 640 360 "Submit"',
    { frameWidth: 1280, frameHeight: 720, displayWidth: 1920, displayHeight: 1080, originX: 0, originY: 0 },
    'watch'
  );
  assert.equal(parsedClick?.kind, 'click');
  assert.equal(parsedClick?.x, 960);
  assert.equal(parsedClick?.y, 540);
  assert.equal(parsedClick?.label, 'Submit');
  assert.equal(parsedClick?.speed, 'watch');

  const parsedDrag = parseOverlayActionFromLine(
    'drag 0 0 1280 720',
    { frameWidth: 1280, frameHeight: 720, displayWidth: 1920, displayHeight: 1080, originX: 0, originY: 0 },
    'fast'
  );
  assert.equal(parsedDrag?.kind, 'drag');
  assert.equal(parsedDrag?.toX, 1920);
  assert.equal(parsedDrag?.toY, 1080);

  const parsedType = parseOverlayActionFromLine(
    'type "hello world"',
    { frameWidth: 1280, frameHeight: 720, displayWidth: 1920, displayHeight: 1080, originX: 0, originY: 0 }
  );
  assert.equal(parsedType?.kind, 'type');
  assert.match(parsedType?.label || '', /hello world/);

  const overlayHtmlPath = path.resolve(__dirname, '..', 'dist', 'renderer', 'overlay.html');
  const pcmWorkletPath = path.resolve(__dirname, '..', 'dist', 'renderer', 'pcm-processor.js');
  assert.ok(fs.existsSync(overlayHtmlPath), 'Expected dist/renderer/overlay.html to exist');
  assert.ok(fs.existsSync(pcmWorkletPath), 'Expected dist/renderer/pcm-processor.js to exist');
  const overlayHtmlContent = fs.readFileSync(overlayHtmlPath, 'utf8');
  assert.match(overlayHtmlContent, /connect-src 'none'/, 'overlay.html must enforce strict CSP connect-src none');

  console.log('[smoke] Phase 2 overlay DPI mapping, parser, built assets & CSP checks passed');

  // Phase 4: Automatic 503/429 session-scoped model fallback checks
  assert.equal(extractTransientStatus('error', 'HTTP 503 Service Unavailable'), 503);
  assert.equal(extractTransientStatus('brain', 'high demand on model'), 503);
  assert.equal(extractTransientStatus('error', 'HTTP 429 rate limit exceeded'), 429);
  assert.equal(extractTransientStatus('error', 'HTTP 401 unauthorized'), null);
  assert.equal(extractTransientStatus('error', 'HTTP 402 insufficient credits'), null);

  // 3.8-flash -> 3.5-flash-lite
  assert.equal(
    getFallbackModel('gemini:gemini-3.8-flash', {
      autoFallback: true,
      secretsPresent: { gemini: true, openrouter: false },
      attemptedProviders: new Set(['gemini:gemini-3.8-flash'])
    }),
    'gemini:gemini-3.5-flash-lite'
  );
  // 3.5-flash-lite -> openrouter/free only if openrouter key present
  assert.equal(
    getFallbackModel('gemini:gemini-3.5-flash-lite', {
      autoFallback: true,
      secretsPresent: { gemini: true, openrouter: false },
      attemptedProviders: new Set(['gemini:gemini-3.5-flash-lite'])
    }),
    null
  );
  assert.equal(
    getFallbackModel('gemini:gemini-3.5-flash-lite', {
      autoFallback: true,
      secretsPresent: { gemini: true, openrouter: true },
      attemptedProviders: new Set(['gemini:gemini-3.5-flash-lite'])
    }),
    'openrouter:openrouter/free'
  );
  // openrouter/free -> 3.5-flash-lite only if gemini key present
  assert.equal(
    getFallbackModel('openrouter:openrouter/free', {
      autoFallback: true,
      secretsPresent: { gemini: false, openrouter: true },
      attemptedProviders: new Set(['openrouter:openrouter/free'])
    }),
    null
  );
  assert.equal(
    getFallbackModel('openrouter:openrouter/free', {
      autoFallback: true,
      secretsPresent: { gemini: true, openrouter: true },
      attemptedProviders: new Set(['openrouter:openrouter/free'])
    }),
    'gemini:gemini-3.5-flash-lite'
  );
  // Never fall back from paid model, fake:demo, ollama, when disabled, or past 1 hop
  assert.equal(
    getFallbackModel('openrouter:openai/gpt-4o-mini', {
      autoFallback: true,
      secretsPresent: { gemini: true, openrouter: true },
      attemptedProviders: new Set(['openrouter:openai/gpt-4o-mini'])
    }),
    null
  );
  assert.equal(
    getFallbackModel('fake:demo', {
      autoFallback: true,
      secretsPresent: { gemini: true, openrouter: true },
      attemptedProviders: new Set(['fake:demo'])
    }),
    null
  );
  assert.equal(
    getFallbackModel('ollama:llama3.2-vision', {
      autoFallback: true,
      secretsPresent: { gemini: true, openrouter: true },
      attemptedProviders: new Set(['ollama:llama3.2-vision'])
    }),
    null
  );
  assert.equal(
    getFallbackModel('gemini:gemini-3.8-flash', {
      autoFallback: false,
      secretsPresent: { gemini: true, openrouter: true },
      attemptedProviders: new Set(['gemini:gemini-3.8-flash'])
    }),
    null
  );
  assert.equal(
    getFallbackModel('gemini:gemini-3.5-flash-lite', {
      autoFallback: true,
      secretsPresent: { gemini: true, openrouter: true },
      attemptedProviders: new Set(['gemini:gemini-3.8-flash', 'gemini:gemini-3.5-flash-lite'])
    }),
    null
  );

  const err503 = classifyProviderError('error', 'HTTP 503 Service Unavailable');
  assert.equal(err503.action?.kind, 'open-models');
  assert.match(err503.message, /503|overloaded/i);

  console.log('[smoke] 503/429 session-scoped model fallback checks passed');

  // Phase 4: Zero-lag overlay (no WH_MOUSE_LL forward), DPI virtual-desk normalization, glide, & safe open allowlist
  const overlaySrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'main', 'overlayWindow.ts'), 'utf8');
  assert.ok(overlaySrc.includes('setIgnoreMouseEvents(true)'), 'Expected overlayWindow.ts to call setIgnoreMouseEvents(true)');
  assert.ok(!overlaySrc.includes('forward: true'), 'overlayWindow.ts must NOT pass { forward: true } (causes global WH_MOUSE_LL lag)');

  assert.deepEqual(
    normalizeVirtualDeskCoord(0, 0, { left: 0, top: 0, width: 1920, height: 1080 }),
    { nx: 0, ny: 0 }
  );
  assert.deepEqual(
    normalizeVirtualDeskCoord(1919, 1079, { left: 0, top: 0, width: 1920, height: 1080 }),
    { nx: 65535, ny: 65535 }
  );
  assert.deepEqual(
    normalizeVirtualDeskCoord(-1920, 0, { left: -1920, top: 0, width: 3840, height: 1080 }),
    { nx: 0, ny: 0 }
  );
  assert.deepEqual(
    normalizeVirtualDeskCoord(-5000, 99999, { left: 0, top: 0, width: 1920, height: 1080 }),
    { nx: 0, ny: 65535 }
  );
  assert.equal(ACTION_SPEED_GLIDE_MS.watch, 180);
  assert.equal(ACTION_SPEED_GLIDE_MS.balanced, 60);
  assert.equal(ACTION_SPEED_GLIDE_MS.fast, 0);

  const indexSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  for (const appName of ['notepad', 'calc', 'paint', 'explorer', 'chrome', 'edge', 'code', 'cmd', 'powershell', 'terminal', 'taskmgr']) {
    assert.ok(indexSrc.includes(`['${appName}'`), `Expected SAFE_OPEN_APPS to include ${appName}`);
  }
  assert.ok(!/shell\s*:\s*true/.test(indexSrc), 'index.ts must never use shell: true');

  console.log('[smoke] Phase 4 zero-lag overlay, DPI 0..65535 normalization, glide, & safe open allowlist checks passed');

  const preExistingPids = new Set(process.platform === 'win32' ? getWindowsStrayPids() : []);

  // Occupy 127.0.0.1:8765 with a dummy server (unless already bound externally) to verify clean ephemeral fallback port
  let dummyBlocker = net.createServer();
  const occupiedByDummy = await new Promise((resolve, reject) => {
    dummyBlocker.once('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        dummyBlocker = null;
        resolve(false);
      } else {
        reject(err);
      }
    });
    dummyBlocker.listen({ host: HOST, port: PORT, exclusive: true }, () => resolve(true));
  });

  const brain = new BrainManager();
  let wsClient = null;
  let activePort = PORT;
  const events = {
    created: null,
    labels: [],
    says: [],
    tasks: [],
    commands: [],
    errors: []
  };

  try {
    console.log(`[smoke] Occupying ${HOST}:${PORT} to test fallback ephemeral brain port...`);
    const started = await brain.start({
      host: HOST,
      port: PORT,
      demoMode: true,
      onLog: (line) => {
        if (line.includes('note:') || line.includes('error') || line.includes('Brain is listening')) {
          console.log(`[brain] ${line}`);
        }
      }
    });
    activePort = started.port;
    assert.ok(started.port !== PORT, `Expected fallback ephemeral port !== ${PORT}, got ${started.port}`);
    assert.ok(started.ownerToken && started.ownerToken.length === 64, 'Expected 64-char hex owner token');
    assert.ok(brain.isRunning(), 'Brain process should be running');
    console.log(`[smoke] Brain started on fallback port ${started.port} via: ${started.commandLabel}`);

    wsClient = new FreefallWsClient({
      onVerified: (info) => {
        events.created = info;
      },
      onLabel: (data) => events.labels.push(data),
      onSay: (data) => events.says.push(data),
      onTaskUpdated: (data) => events.tasks.push(data),
      onCommands: (data) => events.commands.push(data),
      onConfirmRequest: (data) => {
        console.log(`[smoke] Received confirm.request: ${data.summary} (auto-denying)`);
        wsClient.sendConfirmReply(data.confirm_id, false);
      },
      onLiveState: () => {},
      onLiveTranscript: () => {},
      onLiveActivity: () => {},
      onVoiceOut: () => {},
      onError: (data) => events.errors.push(data),
      onClose: () => {},
      onLog: (line) => console.log(`[ws] ${line}`)
    });

    const created = await wsClient.connect({
      url: `ws://${HOST}:${activePort}/v1/session`,
      ownerToken: started.ownerToken,
      mode: 'dry-run',
      displays: [{ id: 1, width_pt: 1280, height_pt: 720, scale: 1, origin: [0, 0] }]
    });
    assert.equal(created.provider, 'fake:demo');
    assert.ok(created.owner_proof && created.owner_proof.length === 64, 'Expected verified owner_proof');
    console.log('[smoke] WebSocket connected & HMAC owner_proof verified');

    // Send a tiny valid JPEG frame so fake:demo can plan immediately
    wsClient.sendScreenFrame({
      jpeg: TINY_JPEG,
      width: 16,
      height: 16,
      displayId: 1,
      scale: 1,
      capturedAt: wsClient.now()
    });

    // Dispatch dry-run prompt
    console.log('[smoke] Sending input.text.append ("show me a dry run")...');
    assert.equal(wsClient.sendText('show me a dry run'), true);

    // Wait up to 15 s for task to finish (or receive say / commands / done task.updated)
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const done = events.tasks.some((t) => t.state === 'done' || t.state === 'stopped');
      if (done) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    console.log(
      `[smoke] Events received: tasks=${events.tasks.length}, says=${events.says.length}, commands=${events.commands.length}, errors=${events.errors.length}`
    );
    if (events.errors.length > 0) {
      console.log('[smoke] Errors:', JSON.stringify(events.errors));
    }
    if (events.says.length > 0) {
      console.log('[smoke] Say:', events.says.map((s) => s.text).join(' | '));
    }
    if (events.commands.length > 0) {
      console.log('[smoke] Commands:', events.commands.flatMap((c) => c.cmds.map((x) => x.line)).join('; '));
    }

    assert.ok(events.tasks.length > 0, 'Expected at least one task.updated event');
    assert.ok(
      events.says.length > 0 || events.commands.length > 0,
      'Expected say or computer.commands events from fake:demo'
    );
    assert.equal(events.errors.length, 0, `Unexpected brain errors: ${JSON.stringify(events.errors)}`);
  } finally {
    if (wsClient) wsClient.close();
    await brain.stop();
    if (occupiedByDummy && dummyBlocker) {
      await new Promise((resolve) => dummyBlocker.close(resolve));
    }
  }

  // Verify port closed and no stray freefall.exe or python.exe worker remains
  await new Promise((r) => setTimeout(r, 500));
  const stillOpen = await isPortOpen(HOST, activePort);
  assert.equal(stillOpen, false, `Expected port ${activePort} to be closed after brain.stop()`);
  assert.equal(brain.isRunning(), false, 'BrainManager should report not running');

  if (process.platform === 'win32' && !process.env.FREEFALL_SMOKE_PORT) {
    const strayPids = getWindowsStrayPids().filter((pid) => !preExistingPids.has(pid));
    assert.equal(strayPids.length, 0, `Expected no new stray freefall/python processes, found PIDs: ${strayPids.join(',')}`);
  }

  console.log('[smoke] Brain stopped cleanly, fallback port closed, zero stray freefall/python processes.');
  console.log('[smoke] ALL CHECKS PASSED');
}

run().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
