export interface HarnessSession { workspace: string; id?: string }
export interface HarnessFile { name: string; text?: string; image?: Uint8Array; mediaType: string }

export class HarnessFailure extends Error {
  constructor(readonly code: "local_harness_unavailable" | "local_harness_failed" | "local_harness_timeout" | "local_harness_attachment_unsupported") {
    super(code);
  }
}
