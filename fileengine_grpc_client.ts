/**
 * FileEngine gRPC client (TypeScript).
 *
 * Targets the canonical `fileengine_rpc` protocol defined in
 * `file_engine_core/proto/fileservice.proto`. Exposes a filesystem-like API
 * equivalent to the Python `ManagedFiles` client.
 *
 * Administration is role-based: pass the `system_admin` role to authorize
 * root-level creation and ACL/role management. The filesystem root may be
 * referenced as the empty string `""` or the all-zeros UUID.
 *
 * On failure, methods THROW a typed {@link FileEngineError} subclass (see
 * `errors.ts`) carrying the operation, target uid, and server message — rather
 * than returning a falsy value. In particular, write operations throw
 * {@link WriteUnavailableError} while the server is temporarily read-only during
 * a primary-database failover; that error's `transient` flag is `true`, so the
 * caller may retry once the primary recovers.
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import * as path from 'path';
import * as fs from 'fs';
import { raiseRpc, checkResponse, NotFoundError, InvalidRequestError } from './errors';
import { Directory } from './directory';

export const ROOT_UID = '';
export const ZERO_UID = '00000000-0000-0000-0000-000000000000';

export {
  FileEngineError,
  ServerUnreachableError,
  ServiceUnavailableError,
  WriteUnavailableError,
  AuthenticationError,
  PermissionDeniedError,
  NotFoundError,
  AlreadyExistsError,
  InvalidRequestError,
  OperationError,
} from './errors';
export {
  Directory, DirectoryOptions, effectiveRoles, groupForRole, isPersonDn, isReservedRole,
} from './directory';

// ----------------------------- typed models ------------------------------ //
export type FileTypeName = 'REGULAR_FILE' | 'DIRECTORY' | 'SYMLINK';
export type PermissionName =
  | 'READ' | 'WRITE' | 'DELETE' | 'LIST_DELETED' | 'UNDELETE' | 'VIEW_VERSIONS'
  | 'RETRIEVE_BACK_VERSION' | 'RESTORE_TO_VERSION' | 'EXECUTE' | 'MANAGE_ACL'
  | 'ACL_INHERIT'
  // The two destroy-data bits. Neither has a single-letter alias, and neither is
  // conferred by the core's tenant_admin bypass — both must be granted
  // explicitly. ERASE additionally does not inherit to descendants.
  //
  // They are typed here because this SDK is a trusted server-side caller, not a
  // document client: the surface restriction in the core's proposal (§5.4.9)
  // excludes WebDAV and CMIS, not an SDK holding the core's own identity.
  | 'CULL_VERSIONS' | 'ERASE';
export type AclEffectName = 'ALLOW' | 'DENY';

export interface AuthenticationContext {
  user: string;
  roles: string[];
  tenant: string;
  claims: { [key: string]: string };
}

export interface FileInfo {
  uid: string;
  name: string;
  parentUid: string;
  type: FileTypeName;
  size: number;
  owner: string;
  permissions: number;
  createdAt: Date | null;
  modifiedAt: Date | null;
  version: string;
  isDir: boolean;
  /** Hidden child renditions (alternate formats); files only, 0 for dirs. */
  renditionCount: number;
  /** True if this file has hidden renditions. */
  hasRenditions: boolean;
}

export interface DirectoryEntry {
  uid: string;
  name: string;
  type: FileTypeName;
  size: number;
  createdAt: Date | null;
  modifiedAt: Date | null;
  versionCount: number;
  isContainer: boolean;
  /** Hidden child renditions (alternate formats); files only, 0 for dirs. */
  renditionCount: number;
  /** True if this file entry has hidden renditions. */
  hasRenditions: boolean;
  /** Soft-deleted; only ever true in a with-deleted listing (dir(uid, true) / listDeleted). */
  deleted: boolean;
  /** Owning user (from the metadata DB). */
  owner: string;
  /** Creator = first revision author (falls back to owner). */
  createdBy: string;
  /** Latest reviser = last revision author (falls back to owner). */
  modifiedBy: string;
}

export interface Revision {
  version: string;
  name: string;
  /**
   * Who uploaded THIS version, as recorded by the core.
   *
   * This used to be filled with the *calling* user, so every version appeared to
   * have been uploaded by whoever was listing them — a confident wrong answer.
   * Empty when the core has no record for that version.
   */
  user: string;
}

/**
 * A byte range over the PLAINTEXT, half-open `[offset, offset + length)`.
 *
 * Both are optional and both default to 0, which means "the whole file" — the
 * same thing an untouched caller has always asked for. The range is never over
 * stored bytes: a caller must not have to know whether the deployment
 * compresses or encrypts.
 */
export interface RangeOptions {
  /** First plaintext byte to return. Must be >= 0. */
  offset?: number;
  /** How many bytes; 0 (the default) means "to the end". Must be >= 0. */
  length?: number;
  /** Read this version instead of the current one. */
  version?: string;
}

/**
 * What the server said about a ranged read (storage_pipeline.md SR-12/13).
 *
 * On a stream this arrives on the FIRST frame and is zero on the rest, so a
 * reader that wants it must not discard that frame.
 */
export interface RangeInfo {
  /**
   * Plaintext length of the whole version, whatever range was asked for.
   * Worth having even for a whole-file read: answering an HTTP Range needs the
   * total, and without this a door has to Stat first.
   */
  totalSize: number;
  rangeStart: number;
  rangeLength: number;
  /** True only when the server actually applied a range. */
  ranged: boolean;
  /**
   * `'seek'` when the cost was proportional to length, `'scan'` when it was
   * proportional to offset+length, `''` from a server too old to say.
   *
   * Part of the contract rather than diagnostics: a range API that silently
   * costs O(offset) is worse than none, because callers design against the
   * promise instead of the behaviour.
   */
  rangeMethod: string;
}

/** The bytes of a ranged read, with what the server said about them. */
export interface RangeResult {
  data: Buffer;
  info: RangeInfo;
}

/** One class of stored content: logical bytes of every version, files, versions. */
export interface StorageClass {
  bytes: number;
  files: number;
  versions: number;
}

/** The calling tenant's own stored content (F4). */
export interface TenantStorage {
  active: StorageClass;
  deleted: StorageClass;     // in the bin
  renditions: StorageClass;  // previews, markup and other derived files
  measuredAt: number;        // Unix seconds; the server caches for ~5 minutes
}

/** The node's cache disk: host-level and shared by every tenant. */
export interface StorageUsage {
  totalSpace: number;
  usedSpace: number;
  availableSpace: number;
  usagePercentage: number;
}

export interface ClientOptions {
  serverAddress?: string;
  userName?: string;
  userRoles?: string[];
  tenant?: string;
  userClaims?: string[] | { [key: string]: string };
  /** Where role membership is read (getRolesForUser, getUsersForRole,
   *  getAllRoles). Omitted: the directory named by FILEENGINE_LDAP_ENDPOINT,
   *  if any. `false`: the core's own role table, which does not hold the
   *  directory's membership and so is normally empty. */
  directory?: Directory | false | null;
}

const PERM_LETTERS: { [k: string]: PermissionName } = {
  r: 'READ', w: 'WRITE', x: 'EXECUTE', d: 'DELETE', l: 'LIST_DELETED',
  u: 'UNDELETE', v: 'VIEW_VERSIONS', b: 'RETRIEVE_BACK_VERSION',
  s: 'RESTORE_TO_VERSION', m: 'MANAGE_ACL', i: 'ACL_INHERIT',
};

function coercePermission(p: PermissionName | string): string {
  if (p.length === 1 && PERM_LETTERS[p.toLowerCase()]) return PERM_LETTERS[p.toLowerCase()];
  return p.toUpperCase();
}

function coerceEffect(e: AclEffectName | string, operation = 'coerceEffect', uid?: string): string {
  const key = String(e).trim().toUpperCase();
  if (key === 'DENY' || key === 'ALLOW') return key;
  // Never default: a typo for 'deny' must not become an ALLOW.
  throw new InvalidRequestError(`effect must be 'allow' or 'deny', got ${JSON.stringify(String(e))}`,
    { operation, uid });
}

/** Convert a server epoch-seconds value to a Date, tolerating the
 *  out-of-range / wrong-unit values some entries carry. Returns null if the
 *  value cannot be interpreted as a sane timestamp. */
function safeDate(ts: number | string | undefined | null): Date | null {
  const n = typeof ts === 'string' ? Number(ts) : ts;
  if (!n || !isFinite(n)) return null;
  for (const div of [1, 1e3, 1e6, 1e9]) {
    const d = new Date((n / div) * 1000);
    const year = d.getUTCFullYear();
    if (year >= 1970 && year <= 9999) return d;
  }
  return null;
}

function resolveProtoPath(): string {
  const candidates = [
    path.join(__dirname, 'fileservice.proto'),        // bundled alongside source
    path.join(__dirname, '..', 'fileservice.proto'),  // when compiled into dist/
    path.join(__dirname, '..', '..', 'file_engine_core', 'proto', 'fileservice.proto'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

const packageDefinition = protoLoader.loadSync(resolveProtoPath(), {
  keepCase: true,
  longs: Number,
  enums: String,
  defaults: true,
  oneofs: true,
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const proto: any = grpc.loadPackageDefinition(packageDefinition).fileengine_rpc;

/** Read this process's service credential. File wins over the env var. */
function readServiceToken(): string {
  const path = (process.env.FILEENGINE_SERVICE_TOKEN_FILE || '').trim();
  if (path) {
    try {
      // Trimmed: a file written by a shell almost always ends in a newline, and
      // a token with a trailing newline authenticates as nobody with nothing in
      // the error to say why.
      const fromFile = fs.readFileSync(path, 'utf8').split('\n')[0].trim();
      if (fromFile) return fromFile;
    } catch {
      // Fall through to the environment: a missing file at startup is a
      // legitimate configuration when the env var is set instead.
    }
  }
  return (process.env.FILEENGINE_SERVICE_TOKEN || '').trim();
}

/** Largest gRPC message either direction. Matches the core server and the
 *  Python client so no peer is the odd one out. */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** Largest body chunk placed in a single message. Bounded on purpose: a
 *  multi-megabyte message monopolises the connection, so content moves as a
 *  series of small messages rather than one large one. */
export const MAX_WIRE_CHUNK = 4 * 1024 * 1024;

/**
 * Refuse a range the server would refuse, before spending a round-trip.
 *
 * A range PAST the end is deliberately not rejected: whether that is empty or
 * an error depends on the version's size, which this side does not know without
 * a round-trip of its own, and guessing would make the client disagree with the
 * server about a boundary case.
 */
function validateRange(offset: number, length: number, operation: string, uid?: string): void {
  // isSafeInteger: past 2**53 a Number no longer names one exact int64 offset.
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new InvalidRequestError(`offset must be a safe integer >= 0, got ${offset}`, { operation, uid });
  }
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new InvalidRequestError(`length must be a safe integer >= 0 (0 means to the end), got ${length}`, { operation, uid });
  }
}

/** Read the range metadata off a response frame. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rangeInfoOf(resp: any): RangeInfo {
  return {
    totalSize: Number(resp?.total_size ?? 0),
    rangeStart: Number(resp?.range_start ?? 0),
    rangeLength: Number(resp?.range_length ?? 0),
    ranged: Boolean(resp?.ranged ?? false),
    rangeMethod: String(resp?.range_method ?? ''),
  };
}

/** An all-zero RangeInfo: what a whole-file read of an empty stream reports. */
function emptyRangeInfo(): RangeInfo {
  return { totalSize: 0, rangeStart: 0, rangeLength: 0, ranged: false, rangeMethod: '' };
}

/**
 * High-level FileEngine client, equivalent to the Python `ManagedFiles`.
 * Stores a default user/roles/tenant/claims used for every call (overridable
 * per call). Methods resolve to friendly values (uid string, Buffer, typed
 * models) and THROW a {@link FileEngineError} subclass on failure.
 */
export class FileEngineClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private client: any;
  /** Empty when no credential is configured, which keeps the SDK usable during
   *  the migration and against a core that does not require service auth. */
  private serviceToken = '';
  private user: string;
  private roles: string[];
  private tenant: string;
  private claims: { [key: string]: string };
  /** Role membership source; null = the core's table. */
  readonly directory: Directory | null;
  private readonly coreRolesExplicit: boolean;
  private warnedCoreRoles = false;

  constructor(options: ClientOptions | string = {}) {
    const opts: ClientOptions = typeof options === 'string' ? { serverAddress: options } : options;
    this.user = opts.userName || 'user';
    this.roles = opts.userRoles || [];
    this.tenant = opts.tenant ?? '';
    this.claims = {};
    if (Array.isArray(opts.userClaims)) {
      for (const c of opts.userClaims) this.claims[c] = c;
    } else if (opts.userClaims) {
      this.claims = { ...opts.userClaims };
    }
    this.coreRolesExplicit = opts.directory === false;
    this.directory = opts.directory === false ? null
      : (opts.directory ?? Directory.fromEnv());
    this.serviceToken = readServiceToken();
    this.client = new proto.FileService(
      opts.serverAddress || 'localhost:50051',
      grpc.credentials.createInsecure(),
      {
        // grpc-js defaults to a 4 MiB RECEIVE limit, which is far below what
        // this platform stores and below what the core is willing to send
        // (server.cpp sets 64 MiB both ways). Left unset, a client could store
        // a file it was then unable to read back. Matched to the server, and to
        // the Python client, so all three agree on the ceiling.
        'grpc.max_receive_message_length': MAX_MESSAGE_BYTES,
        'grpc.max_send_message_length': MAX_MESSAGE_BYTES,
      },
    );
  }

  close(): void {
    grpc.closeClient(this.client);
  }

  setUserInformation(userName?: string, roles?: string[], claims?: string[]): void {
    if (userName) this.user = userName;
    if (roles) this.roles = roles;
    if (claims) { this.claims = {}; for (const c of claims) this.claims[c] = c; }
  }

  private auth(user?: string, roles?: string[], tenant?: string, claims?: { [k: string]: string }): AuthenticationContext {
    return {
      user: user || this.user,
      roles: roles || this.roles,
      tenant: tenant ?? this.tenant,
      claims: claims || this.claims,
    };
  }

  /**
   * The calling service's credential, carried on every RPC in call metadata.
   *
   * See `file_engine_core/design_documents/PROPOSAL_service_authentication.md`.
   * The core cannot otherwise tell which internal service is calling it, so
   * `source_iface` records the door an action came through and the core can
   * refuse a service operations it has no business performing.
   *
   * **This SDK ships no token of its own.** §8.2 declines to issue the SDKs an
   * identity — they speak gRPC directly and are safe only server-side, so
   * minting them a credential would legitimise the weakest path. The SDK
   * carries whatever credential the embedding service was issued.
   *
   * `FILEENGINE_SERVICE_TOKEN_FILE` wins over the plain variable: that is the
   * container path, where an init writes the credential into a shared volume
   * before the service starts, and it keeps the secret out of container
   * metadata where an env var is visible to `docker inspect`.
   */
  private serviceMetadata(): grpc.Metadata {
    const md = new grpc.Metadata();
    if (this.serviceToken) md.set('x-fe-service-token', this.serviceToken);
    return md;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private call<TRes = any>(method: string, request: object): Promise<TRes> {
    return new Promise<TRes>((resolve, reject) => {
      // Metadata is attached here, in the one place every unary call goes
      // through — a per-call-site attachment would eventually miss one, and the
      // miss would be an UNAUTHENTICATED in production rather than a type error.
      this.client[method](request, this.serviceMetadata(),
        (err: grpc.ServiceError | null, response: TRes) => {
          if (err) reject(err); else resolve(response);
        });
    });
  }

  // --------------------------- directory ops --------------------------- //
  async mkdir(parentUid: string, name: string): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('MakeDirectory', { parent_uid: parentUid, name, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'mkdir', parentUid); }
    checkResponse(r, 'mkdir', parentUid);
    return r.uid;
  }

  async dir(uid: string, showDeleted = false): Promise<DirectoryEntry[]> {
    const method = showDeleted ? 'ListDirectoryWithDeleted' : 'ListDirectory';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call(method, { uid, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'dir', uid); }
    checkResponse(r, 'dir', uid, NotFoundError);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (r.entries || []).map((e: any): DirectoryEntry => ({
      uid: e.uid,
      name: e.name,
      type: e.type as FileTypeName,
      size: Number(e.size) || 0,
      createdAt: safeDate(e.created_at),
      modifiedAt: safeDate(e.modified_at),
      versionCount: Number(e.version_count) || 0,
      isContainer: e.type === 'DIRECTORY',
      renditionCount: Number(e.rendition_count) || 0,
      hasRenditions: (Number(e.rendition_count) || 0) > 0,
      deleted: e.deleted === true,
      owner: e.owner || '',
      createdBy: e.created_by || '',
      modifiedBy: e.modified_by || '',
    }));
  }

  listDeleted(uid: string): Promise<DirectoryEntry[]> {
    return this.dir(uid, true);
  }

  /**
   * List a file's hidden renditions (alternate-format children). Renditions are
   * hidden from normal directory listings; pass the file's UID to reveal them.
   * Equivalent to listing the file's UID directly.
   */
  renditions(uid: string): Promise<DirectoryEntry[]> {
    return this.dir(uid, false);
  }

  // ------------------------------ file ops ----------------------------- //
  async touch(parentUid: string, name: string): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('Touch', { parent_uid: parentUid, name, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'touch', parentUid); }
    checkResponse(r, 'touch', parentUid);
    return r.uid;
  }

  async put(uid: string, payload: Buffer | string | null): Promise<number> {
    const data = payload == null ? Buffer.alloc(0) : (typeof payload === 'string' ? Buffer.from(payload) : payload);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('PutFile', { uid, data, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'put', uid); }
    checkResponse(r, 'put', uid);
    return Date.now() / 1000;
  }

  /**
   * Write a new version from an async iterable of chunks, without ever holding
   * the whole file in memory.
   *
   * `put()` sends the payload in one `PutFile` message, so it is bounded by the
   * message limit and by the caller's memory. This uses the client-streaming
   * `StreamFileUpload` RPC — the same one the C++ http_bridge has always used —
   * so the core pulls chunks straight into its storage writer.
   *
   * **Chunking is enforced, not offered.** Whatever sizes the caller yields,
   * this re-splits them so no single message exceeds `chunkSize`. Handing over
   * one large buffer is the natural thing to do and would otherwise produce
   * exactly the oversized message streaming exists to avoid.
   *
   * Wire protocol, matching the bridge's client: the FIRST message carries
   * `uid` + `auth` plus the first body chunk; later messages carry data only.
   * An empty source still sends one message with `uid` + `auth`, so the server
   * has a target and writes an empty version rather than erroring.
   */
  async putStream(
    uid: string,
    chunks: AsyncIterable<Buffer | Uint8Array | string> | Iterable<Buffer | Uint8Array | string>,
    chunkSize: number = MAX_WIRE_CHUNK,
  ): Promise<number> {
    // NaN would make the split loop send an empty slice (an EMPTY version) and
    // Infinity would send one unbounded message: refuse both before any RPC.
    if (typeof chunkSize !== 'number' || !Number.isFinite(chunkSize)) {
      throw new InvalidRequestError(`chunkSize must be a finite number, got ${chunkSize}`,
        { operation: 'putStream', uid });
    }
    const limit = Math.max(1, Math.floor(chunkSize));
    const auth = this.auth();

    return new Promise<number>((resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // Streaming carries the token too: file content moves through these, so
    // covering only the unary calls would leave the highest-volume paths
    // unauthenticated — and it would look like it worked, because everything
    // else would pass.
    const stream: any = this.client.StreamFileUpload(this.serviceMetadata(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (err: grpc.ServiceError | null, response: any) => {
          if (err) { try { raiseRpc(err, 'putStream', uid); } catch (e) { reject(e); } return; }
          try { checkResponse(response, 'putStream', uid); } catch (e) { reject(e); return; }
          resolve(Date.now() / 1000);
        },
      );

      (async () => {
        let first = true;
        try {
          for await (const raw of chunks as AsyncIterable<Buffer | Uint8Array | string>) {
            if (raw == null) continue;
            const buf = typeof raw === 'string' ? Buffer.from(raw) : Buffer.from(raw);
            if (buf.length === 0) continue;   // would end nothing early
            for (let off = 0; off < buf.length; off += limit) {
              const piece = buf.subarray(off, Math.min(off + limit, buf.length));
              const msg = first
                ? { uid, auth, data: piece }
                : { data: piece };
              first = false;
              if (!stream.write(msg)) {
                await new Promise<void>((r) => stream.once('drain', r));
              }
            }
          }
          if (first) stream.write({ uid, auth });
          stream.end();
        } catch (e) {
          stream.destroy(e as Error);
          reject(e);
        }
      })();
    });
  }

  /**
   * Yield a version's content as it arrives, without accumulating the whole
   * file; `version` empty means the current one. The counterpart to `putStream`.
   *
   * Prefer this over `get(uid, back)` for a specific version: that falls back
   * to the unary `GetVersion`, which is capped by the message limit.
   *
   * Caveat that is not this client's to fix: the core writes one gRPC message
   * per chunk its storage layer produces, and that is sometimes the entire
   * file — so the server may still emit one very large message regardless of
   * what this does. Bounding it needs the core to chunk its storage reads.
   */
  async *getStream(uid: string, version = '', range: RangeOptions = {}): AsyncGenerator<Buffer, void, unknown> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // The credential goes here too. This was the ONE call site that omitted it —
    // the comment on putStream above predicts exactly this ("a per-call-site
    // attachment would eventually miss one") — so against a core with service
    // auth required every streamed download failed UNAUTHENTICATED while uploads
    // and unary calls worked, which reads as a core fault rather than a missing
    // argument here.
    const offset = range.offset ?? 0;
    const length = range.length ?? 0;
    validateRange(offset, length, 'getStream', uid);
    const stream: any = this.client.StreamFileDownload(
      { uid, version_timestamp: version, auth: this.auth(), offset, length },
      this.serviceMetadata());
    const queue: Buffer[] = [];
    let done = false;
    let failed: unknown = null;
    let wake: (() => void) | null = null;
    const bump = () => { const w = wake; wake = null; if (w) w(); };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stream.on('data', (resp: any) => {
      try { checkResponse(resp, 'getStream', uid, NotFoundError); }
      catch (e) { failed = e; stream.destroy(); bump(); return; }
      if (resp.data && resp.data.length) queue.push(Buffer.from(resp.data));
      bump();
    });
    stream.on('error', (err: grpc.ServiceError) => {
      try { raiseRpc(err, 'getStream', uid); } catch (e) { failed = e; }
      done = true; bump();
    });
    stream.on('end', () => { done = true; bump(); });

    for (;;) {
      while (queue.length) yield queue.shift() as Buffer;
      if (failed) throw failed;
      if (done) return;
      await new Promise<void>((r) => { wake = r; });
    }
  }

  /**
   * Read file content. `back` selects how many versions back (0 = latest).
   *
   * `range` is appended and optional, so every existing call is unchanged: no
   * range means offset 0, length 0, which the server reads as "the whole file".
   *
   * Use `getRange` instead when you want what the server said about the read —
   * this returns bytes and drops the metadata.
   */
  async get(uid: string, back = 0, range: RangeOptions = {}): Promise<Buffer> {
    const offset = range.offset ?? 0;
    const length = range.length ?? 0;
    validateRange(offset, length, 'get', uid);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    if (back === 0) {
      try { r = await this.call('GetFile', { uid, auth: this.auth(), offset, length }); }
      catch (e) { raiseRpc(e as grpc.ServiceError, 'get', uid); }
      checkResponse(r, 'get', uid, NotFoundError);
      return Buffer.from(r.data);
    }
    const versions = await this.revisions(uid);
    if (versions.length <= back) {
      throw new NotFoundError(`version ${back} back does not exist`, { operation: 'get', uid });
    }
    if (offset || length) {
      // GetVersion is unary and carries no range fields, so a ranged read of an
      // older version goes through the streaming RPC, which takes both a
      // version and a range. Falling back to GetVersion here would silently
      // return the WHOLE version instead of the slice that was asked for.
      const chunks: Buffer[] = [];
      for await (const c of this.getStream(uid, versions[back].version, { offset, length })) {
        chunks.push(c);
      }
      return Buffer.concat(chunks);
    }
    try { r = await this.call('GetVersion', { uid, version_timestamp: versions[back].version, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'get', uid); }
    checkResponse(r, 'get', uid, NotFoundError);
    return Buffer.from(r.data);
  }

  /**
   * Read a byte range and return it WITH what the server said about it.
   *
   * The defaults read the whole file, so this is also how to learn a version's
   * size and whether this deployment can seek, in one call. Read
   * `info.rangeMethod` before building anything that seeks: a v1 payload
   * answers `'scan'`, meaning the cost was proportional to offset+length.
   */
  async getRange(uid: string, range: RangeOptions = {}): Promise<RangeResult> {
    const offset = range.offset ?? 0;
    const length = range.length ?? 0;
    validateRange(offset, length, 'getRange', uid);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    if (!range.version) {
      try { r = await this.call('GetFile', { uid, auth: this.auth(), offset, length }); }
      catch (e) { raiseRpc(e as grpc.ServiceError, 'getRange', uid); }
      checkResponse(r, 'getRange', uid, NotFoundError);
      return { data: Buffer.from(r.data ?? Buffer.alloc(0)), info: rangeInfoOf(r) };
    }
    const chunks: Buffer[] = [];
    let info: RangeInfo | null = null;
    for await (const pair of this.getRangeStream(uid, range)) {
      if (info === null) info = pair.info;
      chunks.push(pair.chunk);
    }
    return { data: Buffer.concat(chunks), info: info ?? emptyRangeInfo() };
  }

  /**
   * Like `getRange`, but yields chunks instead of buffering.
   *
   * Yields `{ info, chunk }`. `info` is the same object every time — read it
   * from the first pair and ignore it after — so a caller streaming a large
   * range never has to choose between the metadata and bounded memory, which is
   * the choice `getRange` forces.
   */
  async *getRangeStream(
    uid: string,
    range: RangeOptions = {},
  ): AsyncGenerator<{ info: RangeInfo; chunk: Buffer }, void, unknown> {
    const offset = range.offset ?? 0;
    const length = range.length ?? 0;
    validateRange(offset, length, 'getRangeStream', uid);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stream: any = this.client.StreamFileDownload(
      { uid, version_timestamp: range.version ?? '', auth: this.auth(), offset, length },
      this.serviceMetadata());
    const queue: Buffer[] = [];
    let info: RangeInfo | null = null;
    let done = false;
    let failed: unknown = null;
    let wake: (() => void) | null = null;
    const bump = () => { const w = wake; wake = null; if (w) w(); };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stream.on('data', (resp: any) => {
      try { checkResponse(resp, 'getRangeStream', uid, NotFoundError); }
      catch (e) { failed = e; stream.destroy(); bump(); return; }
      // SR-12: the metadata rides the FIRST frame and is zero on the rest, so
      // it is taken once. Reading it off every frame would leave totalSize at 0.
      if (info === null) info = rangeInfoOf(resp);
      if (resp.data && resp.data.length) queue.push(Buffer.from(resp.data));
      bump();
    });
    stream.on('error', (err: grpc.ServiceError) => {
      try { raiseRpc(err, 'getRangeStream', uid); } catch (e) { failed = e; }
      done = true; bump();
    });
    stream.on('end', () => { done = true; bump(); });

    for (;;) {
      while (queue.length) {
        yield { info: info ?? emptyRangeInfo(), chunk: queue.shift() as Buffer };
      }
      if (failed) throw failed;
      if (done) return;
      await new Promise<void>((r) => { wake = r; });
    }
  }

  /**
   * Return true if the entity exists, false if it does not. Non-existence is a
   * normal answer; an actual failure (unreachable, read-only, auth) throws.
   */
  async exists(uid: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('Exists', { uid, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'exists', uid); }
    checkResponse(r, 'exists', uid);
    return Boolean(r.exists);
  }

  /** Return a FileInfo for the entity; throws {@link NotFoundError} if absent. */
  async stat(uid: string): Promise<FileInfo> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('Stat', { uid, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'stat', uid); }
    checkResponse(r, 'stat', uid, NotFoundError);
    const i = r.info;
    return {
      uid: i.uid,
      name: i.name,
      parentUid: i.parent_uid || '',
      type: i.type as FileTypeName,
      size: Number(i.size) || 0,
      owner: i.owner || '',
      permissions: Number(i.permissions) || 0,
      createdAt: safeDate(i.created_at),
      modifiedAt: safeDate(i.modified_at),
      version: i.version || '',
      isDir: i.type === 'DIRECTORY',
      renditionCount: Number(i.rendition_count) || 0,
      hasRenditions: (Number(i.rendition_count) || 0) > 0,
    };
  }

  /** True if the entity is a directory (false if it does not exist). */
  async isDir(uid: string): Promise<boolean> {
    try { return (await this.stat(uid)).isDir; }
    catch (e) { if (e instanceof NotFoundError) return false; throw e; }
  }

  async getParent(uid: string): Promise<string> {
    try { return (await this.stat(uid)).parentUid; }
    catch (e) { if (e instanceof NotFoundError) return ''; throw e; }
  }

  async fileName(uid: string): Promise<string[]> {
    try { return [(await this.stat(uid)).name]; }
    catch (e) { if (e instanceof NotFoundError) return []; throw e; }
  }

  async getFileMtime(uid: string): Promise<Date | null> {
    try { return (await this.stat(uid)).modifiedAt; }
    catch (e) { if (e instanceof NotFoundError) return null; throw e; }
  }

  async getFolderCdate(uid: string): Promise<Date | null> {
    try { return (await this.stat(uid)).createdAt; }
    catch (e) { if (e instanceof NotFoundError) return null; throw e; }
  }

  // -------------------------- manipulation ----------------------------- //
  async rename(uid: string, newName: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('Rename', { uid, new_name: newName, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'rename', uid); }
    checkResponse(r, 'rename', uid);
    return true;
  }

  async move(sourceUid: string, destinationUid: string, newName?: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('Move', { source_uid: sourceUid, destination_parent_uid: destinationUid, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'move', sourceUid); }
    checkResponse(r, 'move', sourceUid);
    if (newName) await this.rename(sourceUid, newName);
    return true;
  }

  async copy(sourceUid: string, destinationUid: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('Copy', { source_uid: sourceUid, destination_parent_uid: destinationUid, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'copy', sourceUid); }
    checkResponse(r, 'copy', sourceUid);
    return true;
  }

  async remove(uid: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try {
      const info = await this.call('Stat', { uid, auth: this.auth() });
      if (info.success && info.info.type === 'DIRECTORY') {
        r = await this.call('RemoveDirectory', { uid, auth: this.auth() });
      } else {
        r = await this.call('RemoveFile', { uid, auth: this.auth() });
      }
    } catch (e) { raiseRpc(e as grpc.ServiceError, 'remove', uid); }
    checkResponse(r, 'remove', uid);
    return true;
  }

  async undeleteFile(uid: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('UndeleteFile', { uid, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'undeleteFile', uid); }
    checkResponse(r, 'undeleteFile', uid);
    return true;
  }

  // ------------------------------ versions ----------------------------- //
  async revisions(uid: string): Promise<Revision[]> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('ListVersions', { uid, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'revisions', uid); }
    checkResponse(r, 'revisions', uid, NotFoundError);
    // Prefer `entries`, which carries the uploader. `versions` is the older
    // timestamp-only field, still populated by the core; falling back to it keeps
    // this working against a core that predates the change — with an empty user
    // rather than a wrong one.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries: any[] = r.entries || [];
    if (entries.length) {
      return entries.map((e): Revision => ({
        version: e.version_timestamp,
        name: uid,
        user: e.revised_by || '',
      }));
    }
    return (r.versions || []).map((ts: string): Revision => ({ version: ts, name: uid, user: '' }));
  }

  async restoreToVersion(uid: string, versionTimestamp: string): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('RestoreToVersion', { uid, version_timestamp: versionTimestamp, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'restoreToVersion', uid); }
    checkResponse(r, 'restoreToVersion', uid);
    return r.restored_version;
  }

  async purgeOldVersions(uid: string, keepCount: number): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('PurgeOldVersions', { uid, keep_count: keepCount, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'purgeOldVersions', uid); }
    checkResponse(r, 'purgeOldVersions', uid);
    return true;
  }

  // ------------------------------ metadata ----------------------------- //
  async setMetadataValue(uid: string, key: string, value: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('SetMetadata', { uid, key, value, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'setMetadataValue', uid); }
    checkResponse(r, 'setMetadataValue', uid);
    return true;
  }

  async getMetadataValue(uid: string, key: string): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetMetadata', { uid, key, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getMetadataValue', uid); }
    checkResponse(r, 'getMetadataValue', uid, NotFoundError);
    return r.value;
  }

  async getMetadataValues(uid: string): Promise<{ [k: string]: string }> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetAllMetadata', { uid, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getMetadataValues', uid); }
    checkResponse(r, 'getMetadataValues', uid, NotFoundError);
    return r.metadata || {};
  }

  async deleteMetadataValue(uid: string, key: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('DeleteMetadata', { uid, key, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'deleteMetadataValue', uid); }
    checkResponse(r, 'deleteMetadataValue', uid);
    return true;
  }

  async getMetadataForVersion(uid: string, version: string, key: string): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetMetadataForVersion', { uid, version_timestamp: String(version), key, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getMetadataForVersion', uid); }
    checkResponse(r, 'getMetadataForVersion', uid, NotFoundError);
    return r.value;
  }

  async getAllMetadataForVersion(uid: string, version: string): Promise<{ [k: string]: string }> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetAllMetadataForVersion', { uid, version_timestamp: String(version), auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getAllMetadataForVersion', uid); }
    checkResponse(r, 'getAllMetadataForVersion', uid, NotFoundError);
    return r.metadata || {};
  }

  // --------------------------- permissions ----------------------------- //
  // `claims` lets CLAIM-type (ABAC) rules match — pass the requester's auth
  // claims (key->value). Omit for plain user/role checks.
  async checkPermission(resourceUid: string, permission: PermissionName | string, user?: string, roles?: string[], claims?: { [k: string]: string }): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try {
      r = await this.call('CheckPermission', {
        resource_uid: resourceUid,
        required_permission: coercePermission(permission),
        auth: this.auth(user, roles, undefined, claims),
      });
    } catch (e) { raiseRpc(e as grpc.ServiceError, 'checkPermission', resourceUid); }
    checkResponse(r, 'checkPermission', resourceUid);
    return Boolean(r.has_permission);
  }

  /**
   * Resolve a principal's full effective permission set on a resource in one
   * call, without accessing the entity. Returns permission names (e.g.
   * ['READ','WRITE']). Intended for systems that must respect filesystem
   * permissions (e.g. a search indexer). `claims` are forwarded on the auth
   * context and feed CLAIM-type (ABAC) rule matching.
   */
  async getEffectivePermissions(
    resourceUid: string,
    user?: string,
    roles?: string[],
    claims?: { [k: string]: string },
  ): Promise<PermissionName[]> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try {
      r = await this.call('GetEffectivePermissions', {
        resource_uid: resourceUid,
        auth: this.auth(user, roles, undefined, claims),
      });
    } catch (e) { raiseRpc(e as grpc.ServiceError, 'getEffectivePermissions', resourceUid); }
    checkResponse(r, 'getEffectivePermissions', resourceUid);
    return (r.permissions || []) as PermissionName[];
  }

  async grantPermission(resourceUid: string, principal: string, permission: PermissionName | string, effect: AclEffectName | string = 'ALLOW'): Promise<boolean> {
    const eff = coerceEffect(effect, 'grantPermission', resourceUid);   // before the RPC try: never re-wrapped
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try {
      r = await this.call('GrantPermission', {
        resource_uid: resourceUid, principal,
        permission: coercePermission(permission), effect: eff,
        auth: this.auth(),
      });
    } catch (e) { raiseRpc(e as grpc.ServiceError, 'grantPermission', resourceUid); }
    checkResponse(r, 'grantPermission', resourceUid);
    return true;
  }

  async revokePermission(resourceUid: string, principal: string, permission: PermissionName | string, effect: AclEffectName | string = 'ALLOW'): Promise<boolean> {
    const eff = coerceEffect(effect, 'revokePermission', resourceUid);   // before the RPC try: never re-wrapped
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try {
      r = await this.call('RevokePermission', {
        resource_uid: resourceUid, principal,
        permission: coercePermission(permission), effect: eff,
        auth: this.auth(),
      });
    } catch (e) { raiseRpc(e as grpc.ServiceError, 'revokePermission', resourceUid); }
    checkResponse(r, 'revokePermission', resourceUid);
    return true;
  }

  // ------------------------------- roles ------------------------------- //
  async createRole(role: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('CreateRole', { role, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'createRole'); }
    checkResponse(r, 'createRole');
    return true;
  }

  async deleteRole(role: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('DeleteRole', { role, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'deleteRole'); }
    checkResponse(r, 'deleteRole');
    return true;
  }

  async assignUserToRole(targetUser: string, role: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('AssignUserToRole', { user: targetUser, role, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'assignUserToRole'); }
    checkResponse(r, 'assignUserToRole');
    return true;
  }

  async removeUserFromRole(targetUser: string, role: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('RemoveUserFromRole', { user: targetUser, role, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'removeUserFromRole'); }
    checkResponse(r, 'removeUserFromRole');
    return true;
  }

  // Role READS come from the directory, which holds membership; the core's
  // role table does not (roles travel on each request), so asking it who is
  // in a role answered "nobody". Without a directory they fall back to the
  // core, with a warning, as before.
  private roleTenant(): string { return this.tenant || 'default'; }

  private warnCoreRoles(operation: string): void {
    if (this.coreRolesExplicit || this.warnedCoreRoles) return;
    this.warnedCoreRoles = true;
    console.warn(`${operation}: no directory configured (FILEENGINE_LDAP_ENDPOINT); reading the `
      + 'core\'s role table, which does not hold the directory\'s membership');
  }

  /** The roles `targetUser` (a uid or an email) holds in this tenant, as
   *  sign-in gives them: reserved group names dropped, tenant_admin /
   *  erasure_admin derived from administrators / erasure_admins. [] for
   *  someone who is not a member. */
  async getRolesForUser(targetUser: string): Promise<string[]> {
    if (this.directory) return this.directory.rolesForUser(targetUser, this.roleTenant());
    this.warnCoreRoles('getRolesForUser');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetRolesForUser', { user: targetUser, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getRolesForUser'); }
    checkResponse(r, 'getRolesForUser');
    return r.roles || [];
  }

  /** The uids of the people in `role` in this tenant, sorted, at most
   *  `limit` (1..1000). tenant_admin / erasure_admin list the groups they
   *  come from; other reserved names list nobody. Service accounts and the
   *  group's placeholder entry are left out. */
  async getUsersForRole(role: string, limit = 500): Promise<string[]> {
    if (this.directory) return (await this.directory.usersForRole(role, this.roleTenant(), limit)).users;
    this.warnCoreRoles('getUsersForRole');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetUsersForRole', { role, auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getUsersForRole'); }
    checkResponse(r, 'getUsersForRole');
    return r.users || [];
  }

  /** Every role defined in this tenant (reserved names left out), sorted. */
  async getAllRoles(): Promise<string[]> {
    if (this.directory) return this.directory.allRoles(this.roleTenant());
    this.warnCoreRoles('getAllRoles');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetAllRoles', { auth: this.auth() }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getAllRoles'); }
    checkResponse(r, 'getAllRoles');
    return r.roles || [];
  }

  // --------------------------- administrative -------------------------- //
  async getStorageUsage(): Promise<StorageUsage> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetStorageUsage', { auth: this.auth(), tenant: this.tenant }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getStorageUsage'); }
    checkResponse(r, 'getStorageUsage');
    return {
      totalSpace: Number(r.total_space) || 0,
      usedSpace: Number(r.used_space) || 0,
      availableSpace: Number(r.available_space) || 0,
      usagePercentage: Number(r.usage_percentage) || 0,
    };
  }

  /**
   * The caller's own tenant, by class (F4). triggerSync() was removed with
   * this: the server never acted on it, and object-store sync runs on its own.
   */
  async getTenantStorage(): Promise<TenantStorage> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let r: any;
    try { r = await this.call('GetTenantStorage', { auth: this.auth(), tenant: this.tenant }); }
    catch (e) { raiseRpc(e as grpc.ServiceError, 'getTenantStorage'); }
    checkResponse(r, 'getTenantStorage');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cls = (c: any): StorageClass => ({
      bytes: Number(c?.bytes) || 0,
      files: Number(c?.files) || 0,
      versions: Number(c?.versions) || 0,
    });
    return {
      active: cls(r.active),
      deleted: cls(r.deleted),
      renditions: cls(r.renditions),
      measuredAt: Number(r.measured_at) || 0,
    };
  }
}

export default FileEngineClient;
