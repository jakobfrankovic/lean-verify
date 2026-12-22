import Anchor

namespace Proof
open Anchor

theorem target_frame (path fileText : String) (s0 s' : State)
    (o : Outcome (List (List String)) Err)
    (_ : R_readCsv path fileText s0 o s') : FramePreserved s0 s' := trivial

-- The expectation is independent of the extracted scanner. Kernel reduction
-- computes the actual list of fields, including the escaped quote and newline.
theorem target_contract (path fileText : String) (s0 s' : State)
    (o : Outcome (List (List String)) Err)
    (h : R_readCsv path fileText s0 o s') :
    (fileText = "\"SI, West\",42\r\n" → o = Outcome.ret [["SI, West", "42"]]) ∧
    (fileText = "\"a\"\"b\nq\",\n" → o = Outcome.ret [["a\"b\nq", ""]]) ∧
    (fileText = "\"oops" → o = Outcome.exn (.generic "unclosed quote")) := by
  refine ⟨?_, ?_, ?_⟩ <;> intro he <;> subst fileText <;> exact h.1

end Proof
