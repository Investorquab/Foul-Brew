// Some chain libraries expect Node's Buffer. Load before anything else.
import { Buffer } from "buffer";

globalThis.Buffer ??= Buffer;
