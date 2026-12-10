import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

// Changes to a file's bytes, for inputs that are broken below the XML: a
// cut, bytes overwritten, inserted or deleted, or bytes after the end.

export type ByteMutation =
  | { kind: "truncate"; at: number }
  | { kind: "overwrite"; at: number; bytes: Uint8Array }
  | { kind: "insert"; at: number; bytes: Uint8Array }
  | { kind: "delete"; at: number; length: number }
  | { kind: "append"; bytes: Uint8Array };

export function drawByteMutation(tc: TestCase, size: number): ByteMutation {
  const at = tc.draw(gs.integers({ minValue: 0, maxValue: size }), "at");
  const bytes = () => tc.draw(gs.binary({ minSize: 1, maxSize: 64 }), "bytes");

  switch (
    tc.draw(
      gs.sampledFrom([
        "truncate",
        "overwrite",
        "insert",
        "delete",
        "append",
      ] as const),
    )
  ) {
    case "truncate":
      return { kind: "truncate", at };
    case "overwrite":
      return { kind: "overwrite", at, bytes: bytes() };
    case "insert":
      return { kind: "insert", at, bytes: bytes() };
    case "delete":
      return {
        kind: "delete",
        at,
        length: tc.draw(
          gs.oneOf(
            gs.integers({ minValue: 1, maxValue: 64 }),
            gs.integers({ minValue: 1, maxValue: 4096 }),
          ),
        ),
      };
    case "append":
      return { kind: "append", bytes: bytes() };
  }
}

export function applyBytes(
  input: Uint8Array,
  mutation: ByteMutation,
): Uint8Array {
  const before = input.subarray(0, "at" in mutation ? mutation.at : 0);
  switch (mutation.kind) {
    case "truncate":
      return before;
    case "overwrite": {
      const out = Uint8Array.from(input);
      out.set(
        mutation.bytes.subarray(0, out.length - mutation.at),
        mutation.at,
      );
      return out;
    }
    case "insert":
      return Buffer.concat([
        before,
        mutation.bytes,
        input.subarray(mutation.at),
      ]);
    case "delete":
      return Buffer.concat([
        before,
        input.subarray(mutation.at + mutation.length),
      ]);
    case "append":
      return Buffer.concat([input, mutation.bytes]);
  }
}
