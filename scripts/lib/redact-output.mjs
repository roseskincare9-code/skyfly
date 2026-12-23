// Preloaded into Node in workflows whose run logs are public: every node command there is written
// `node --import ./scripts/lib/redact-output.mjs …` (GitHub refuses NODE_OPTIONS through $GITHUB_ENV).
// Every console line is redacted (src/lib/logSafety.js), so no order reference, amount, email or phone
// number is printed. ::add-mask:: commands pass unchanged. Checked by test/log-privacy.test.js.
import { installLogRedaction } from '../../src/lib/logSafety.js';

installLogRedaction();
