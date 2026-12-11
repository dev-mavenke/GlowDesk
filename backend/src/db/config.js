import net from 'node:net';

function ipv4Socket() {
  const socket = new net.Socket();
  const connect = socket.connect.bind(socket);
  // pg calls stream.connect(port, host); constrain only DNS address-family
  // selection, while retaining the hostname for TLS/SNI certificate checks.
  socket.connect = (port, host) => connect({ port, host, family: 4 });
  return socket;
}

/** Shared PostgreSQL connection settings. Never log the URL or parsed credentials. */
export function databaseTarget(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('DATABASE_URL is required');
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('DATABASE_URL must use the PostgreSQL protocol');
  // node-postgres lets query parameters override authority host/port.
  // Report the effective target without invoking the parser on sslmode=require,
  // which emits a forward-compatibility warning before poolConfig normalizes it.
  return {
    hostname: String(url.searchParams.get('host') || url.hostname).replace(/^\[|\]$/g, ''),
    port: Number(url.searchParams.get('port') || url.port || 5432),
    sslmode: url.searchParams.get('sslmode'),
  };
}

export function poolConfig({
  connectionString = process.env.DATABASE_URL,
  dbSsl = process.env.DB_SSL,
  max = 5,
  idleTimeoutMillis = 30000,
  connectionTimeoutMillis = 10000,
  forceIPv4 = process.env.DB_FORCE_IPV4 === 'true',
} = {}) {
  const { hostname, sslmode } = databaseTarget(connectionString);
  const neonHost = hostname.endsWith('.neon.tech');
  const urlRequiresTls = ['require', 'verify-ca', 'verify-full'].includes((sslmode || '').toLowerCase());
  if (dbSsl === 'false' && (neonHost || urlRequiresTls)) {
    throw new Error('SSL cannot be disabled for a Neon or sslmode-required DATABASE_URL');
  }
  const tlsEnabled = dbSsl === 'true' || neonHost || urlRequiresTls;
  const normalizedUrl = new URL(connectionString);
  if (tlsEnabled) normalizedUrl.searchParams.set('sslmode', 'verify-full');
  return {
    connectionString: normalizedUrl.toString(),
    // `true` leaves Node TLS certificate validation enabled. Do not use rejectUnauthorized:false.
    ssl: tlsEnabled ? true : undefined,
    ...(forceIPv4 === true || forceIPv4 === 'true' ? { stream: ipv4Socket } : {}),
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
  };
}
