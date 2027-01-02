import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';

export type DocmostConfig = {
  baseUrl: string;
  email: string;
  password: string;
  authToken: string | undefined;
  sessionFile: string;
  collabUrl: string;
  importWaitMs: number;
  /** The one folder the file tools read and write, or undefined when local paths are off. */
  filesDir: string | undefined;
};

export const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export const packageVersion = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))).version;

const envFilePath = join(packageRoot, '.env');

const cacheDirectory = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'docmost-mcp');

// A .env file is a convenience of a source checkout. An installed package never reads one, so a file that lands in
// its folder cannot change how the server starts.
const isCheckout = existsSync(join(packageRoot, '.git'));
let envFileLoaded = false;

const loadEnvFile = () => {
  if (envFileLoaded || !isCheckout || !existsSync(envFilePath)) {
    return;
  }
  envFileLoaded = true;
  process.loadEnvFile(envFilePath);
  console.error(`Loaded settings from ${envFilePath}.`);
};

export const DEFAULT_FILES_DIR = join(homedir(), 'docmost-files');

export const loadConfig = ({ http }: { http: boolean }): DocmostConfig => {
  loadEnvFile();

  const tokenSetting = process.env.DOCMOST_AUTH_TOKEN?.trim().replace(/^authToken=/, '') || undefined;
  const hasPassword = Boolean(process.env.DOCMOST_EMAIL && process.env.DOCMOST_PASSWORD);
  if (tokenSetting !== undefined && hasPassword) {
    console.error('DOCMOST_AUTH_TOKEN is ignored because DOCMOST_EMAIL and DOCMOST_PASSWORD are set.');
  }
  const authToken = hasPassword ? undefined : tokenSetting;
  // A token with such a character cannot be sent as a header, and the error for that would quote it to the model.
  // A token that is not used is not checked, so a stray one does not stop a login by email and password.
  if (authToken !== undefined && /[^\x21-\x7e]/.test(authToken)) {
    throw new Error(
      'DOCMOST_AUTH_TOKEN holds a space, a line break or another character that a session token never has. Copy the value of the authToken cookie again.',
    );
  }
  const missingVariables = (
    authToken === undefined ? ['DOCMOST_URL', 'DOCMOST_EMAIL', 'DOCMOST_PASSWORD'] : ['DOCMOST_URL']
  ).filter((variableName) => !process.env[variableName]);
  if (missingVariables.length > 0) {
    throw new Error(
      `Missing ${missingVariables.join(', ')}. Pass them as env vars in your MCP client config${isCheckout ? `, or put them in ${envFilePath}` : ''}.${authToken === undefined ? ' For an account with MFA, set DOCMOST_AUTH_TOKEN instead of the email and password.' : ''}`,
    );
  }

  const baseUrl = new URL(process.env.DOCMOST_URL ?? '').origin;
  const email = process.env.DOCMOST_EMAIL ?? '';
  const accountKey = createHash('sha256').update(`${baseUrl}\n${email}`).digest('hex').slice(0, 16);
  const collabUrl = new URL(process.env.DOCMOST_COLLAB_URL || `${baseUrl}/collab`);
  collabUrl.protocol = collabUrl.protocol.replace(/^http/, 'ws');
  const importWaitSeconds = Number(process.env.DOCMOST_IMPORT_WAIT_SECONDS || '120');
  if (!Number.isFinite(importWaitSeconds) || importWaitSeconds < 0) {
    throw new Error(
      `Invalid DOCMOST_IMPORT_WAIT_SECONDS ${process.env.DOCMOST_IMPORT_WAIT_SECONDS}; pass a number of seconds.`,
    );
  }

  const filesSetting = process.env.DOCMOST_FILES_DIR?.trim();
  // Over HTTP the caller is another machine, so local paths stay off until the server's owner names a folder.
  const filesDir = filesSetting
    ? resolve(filesSetting.replace(/^~(?=$|[\\/])/, homedir()))
    : http
      ? undefined
      : DEFAULT_FILES_DIR;

  return {
    baseUrl,
    email,
    password: process.env.DOCMOST_PASSWORD ?? '',
    authToken,
    sessionFile: join(cacheDirectory, `session-${accountKey}.json`),
    collabUrl: collabUrl.toString(),
    importWaitMs: importWaitSeconds * 1000,
    filesDir,
  };
};

export const loadReadOnly = (): boolean => {
  loadEnvFile();
  const value = (process.env.DOCMOST_READ_ONLY ?? '').trim().toLowerCase();
  if (['', 'false', '0', 'no'].includes(value)) {
    return false;
  }
  if (['true', '1', 'yes'].includes(value)) {
    return true;
  }
  throw new Error(`Invalid DOCMOST_READ_ONLY ${process.env.DOCMOST_READ_ONLY}; pass true or false.`);
};

export type HttpConfig = {
  host: string;
  port: number;
  token: string;
};

const MIN_TOKEN_LENGTH = 16;

export const isLoopbackHost = (host: string) =>
  host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

export const loadHttpConfig = (args: string[]): HttpConfig | undefined => {
  loadEnvFile();
  const { values } = parseArgs({
    args,
    options: { http: { type: 'boolean' }, port: { type: 'string' }, host: { type: 'string' } },
  });
  const portText = values.port ?? process.env.DOCMOST_MCP_PORT;
  if (!values.http && portText === undefined) {
    return undefined;
  }

  const port = Number(portText ?? '3000');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port ${portText}; pass --port or DOCMOST_MCP_PORT as a number from 0 to 65535.`);
  }
  const host = values.host ?? (process.env.DOCMOST_MCP_HOST || '127.0.0.1');
  // Loopback is no exception: every other program and account on the machine can reach a loopback port.
  const token = process.env.DOCMOST_MCP_TOKEN ?? '';
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `Set DOCMOST_MCP_TOKEN to a secret of at least ${MIN_TOKEN_LENGTH} characters to serve over HTTP; clients send it as a Bearer token.`,
    );
  }
  return { host, port, token };
};
