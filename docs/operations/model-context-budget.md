# Model context budgets

Every CollectiveUI model step gets a bounded copy of conversation history. The default context window is 16,384 tokens; administrators can set **Model context window** on a model app when they know its supported size. The existing **Max output tokens** setting is reserved for generation, with a 2,048-token default when unset. If an app's output reserve is larger, the default window grows enough to leave 1,024 input tokens. The remaining window is available for system instructions, tool definitions, and input messages.

The harness checks the budget before each model request, including tool and approval continuations and each speaker in a group reply. Only the tool definitions offered on that step count toward the budget. For example, a first step with a shortlist can fit even when the full catalog would exceed the window. Each check starts from the original messages and completed results, so evidence shortened for one step can return in full on a later step.

When the prompt fits, the model receives the complete input. When it exceeds the budget, the harness makes room in this order.

1. Shorten earlier tool output, starting with the oldest result the model has already had a turn to read.
2. Omit whole older conversation turns, starting with the oldest. The instructions tell the model how many turns were omitted. In Native group chats, each user request stays with its speakers' replies, even for a bot joining the discussion for the first time. The current request stays with its handoff.
3. If the latest tool exchange still exceeds the budget, send excerpts from its tool results. For example, a page returned by `fetch_url` may contain 30,000 characters. The model can use the beginning and end of the page to answer the original question, even on the default window.

Each excerpt marks the omitted middle. Text within MCP results can be shortened alongside intact file parts. Common JSON results keep their fields, while large nested results or arrays can become a labeled excerpt of the serialized JSON. Tool errors retain their error type. The latest request, tool call IDs and arguments, approval records, and configured instructions stay intact.

The chat receives a transient notice when retained tool output is shortened or whole turns are omitted. These adjustments affect the input sent to the model. The original result remains in the conversation record, and making an excerpt requires no model call or tool execution.

The estimator is intentionally conservative, not provider-exact: it counts UTF-8 text bytes, message framing, serialized provider metadata, and a fixed allowance for inline images. Unknown or remote multimodal content fails closed. Providers tokenize text, images, and tool schemas differently, so the configured window should be the provider's documented context size; this guard reduces oversized requests but is not a tokenizer-level guarantee.

Attachment lookup remains scoped to the conversation owner's attachment records. Compaction only changes the model-bound copy; the full persisted branch remains available for later turns.

## How Native bots finish after using tools

**Max steps per run** includes the final answer. Set it to at least two if a bot needs to call a local tool and then explain its result. With one step, a fresh request can still use a tool. If that uses the entire allowance, the conversation keeps the result and reports that the bot reached its limit. Check the result before repeating any action.

After local tools return, the Native harness reserves the last available step for an answer with tools disabled. If the next request would exceed the context window even after compaction, the harness can take that step early. It checks the prompt again without tool definitions and sends a notice if it fits. If the evidence still cannot fit, the request stops before dispatch. This check never repeats a tool call, adds a model step, or extends the deadline. Approval and delegated-task pauses retain the original limits.

Direct chats, routines, delegated tasks, and individual group speakers use this behavior. Bedrock Converse needs tool definitions to retain structured tool history. For the final answer it receives labeled calls and results as data, with file blocks kept separate. Hermes and Codex manage their own tool loops.

An empty, filtered, interrupted, or truncated Native reply carries an explanation alongside any partial text and completed tool results. A failed group speaker cannot start a handoff from a partial mention. Other speakers the user requested can still respond. Web, iOS, and macOS use the existing chat error and tool displays. Context notices appear as a toast on web and a banner on iOS and macOS.
