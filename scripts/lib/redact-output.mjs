// Preloaded into Node for workflows whose run logs are public (NODE_OPTIONS=--import=…, set by the
// "Redact order data from this run's output" step): every console line is redacted (src/lib/logSafety.js),
// so no order reference, amount, email or phone number is printed. ::add-mask:: commands pass unchanged.
import { installLogRedaction } from '../../src/lib/logSafety.js';

installLogRedaction();
