import { ApiError } from './api'
import type { PendingSubmission, SubmissionLedger } from './state'

/** A later rejection says nothing about whether an earlier, unacknowledged attempt ran. */
export async function submitWithIdentity<T>(
  ledger: SubmissionLedger,
  key: string,
  payload: Omit<PendingSubmission, 'clientRequestId'>,
  send: (submission: PendingSubmission) => Promise<T>,
): Promise<T> {
  const existing = ledger.pending(key)
  const alreadyUncertain = existing !== null
  const attachmentsRequired = existing?.attachmentsRequired === true || payload.attachmentsRequired === true || !!existing?.attachmentManifest?.length || !!payload.attachmentManifest?.length
  if (attachmentsRequired && !existing?.attachments?.length && !payload.attachments?.length) throw new Error('刷新后需要重新选择并核对原附件；核对前不会重试提交。')
  const submission = ledger.begin(key, payload)
  try {
    const result = await send(submission)
    ledger.settle(key, submission.clientRequestId)
    return result
  } catch (cause) {
    // Validation can release a brand-new request. Auth/transport failures require re-pairing or reconciliation.
    if (!alreadyUncertain && cause instanceof ApiError && [400, 404, 409, 413, 422, 429].includes(cause.status)) ledger.settle(key, submission.clientRequestId)
    throw cause
  }
}
