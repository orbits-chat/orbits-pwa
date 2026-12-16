import { create, fromBinary, toBinary, type DescMessage, type MessageInitShape, type MessageShape } from '@bufbuild/protobuf'
import { ErrorSchema, Error_Code } from '../gen/orbits/v1/frame_pb'
import { platform } from '../platform'
import { ApiError } from './errors'
import { t } from '../i18n'

export { ApiError }

/** Set by the client: called once when the server says the session is gone (401). */
export let onUnauthenticated: () => void = () => {}
export const setOnUnauthenticated = (cb: () => void) => { onUnauthenticated = cb }

const PROTOBUF = 'application/x-protobuf'

/** One REST call; body and response are protobuf messages (CG 2). */
export async function rest<O extends DescMessage, I extends DescMessage = DescMessage>(
  method: string,
  path: string,
  out: O | null,
  body?: { schema: I; value: MessageInitShape<I> },
): Promise<MessageShape<O>> {
  const headers: Record<string, string> = { Accept: PROTOBUF }
  const token = platform.getItem('token')
  if (token) headers.Authorization = `Bearer ${token}`
  if (body) headers['Content-Type'] = PROTOBUF
  let res: Response
  try {
    res = await fetch(platform.apiBase + path, {
      method,
      headers,
      body: body ? toBinary(body.schema, create(body.schema, body.value)) : undefined,
      signal: AbortSignal.timeout(15_000), // a hanging proxy must not block startup
    })
  } catch {
    throw new ApiError(Error_Code.CODE_UNSPECIFIED, t('Cannot reach the server'))
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (!res.ok) {
    let err: ApiError
    try {
      const e = fromBinary(ErrorSchema, bytes)
      err = new ApiError(e.code, e.message, res.status)
    } catch {
      err = new ApiError(Error_Code.INTERNAL, `HTTP ${res.status}`, res.status)
    }
    if (res.status === 401 && token) onUnauthenticated()
    throw err
  }
  return (out ? fromBinary(out, bytes) : undefined) as MessageShape<O>
}
