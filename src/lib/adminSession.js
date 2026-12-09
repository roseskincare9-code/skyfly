import { randomBytes } from 'node:crypto';
// Super Admin sessions. Being a platform admin (users.is_platform_admin, set only by another Super
// Admin or the grant-admin script) is not enough on its own: the Super Admin area and support access
// to a client's workspace also need a Super Admin sign-in on this session (password entered again at
// /admin/login), which lasts ADMIN_SESSION_HOURS. Nothing the browser sends can grant it.
export const ADMIN_SESSION_HOURS = 8;

export function adminVerified(req) {
  const s = req.session;
  return Boolean(s?.userId && s.adminUserId === s.userId && s.adminVerifiedAt && Date.now() - s.adminVerifiedAt < ADMIN_SESSION_HOURS * 3600e3);
}

// Only same-site paths in the admin area or a workspace are followed after signing in.
export const safeAdminNext = (next) => (/^\/(admin(\/[\w./?=&-]*)?|businesses\/\d+[\w./?=&-]*)$/.test(String(next ?? '')) ? String(next) : '/admin');

// A random reference for this Super Admin sign-in (not the session ID, which must never be logged). Created at
// sign-in and written to its "admin.signed_in" audit entry, so every view can be traced back to that sign-in.
export function adminSessionRef(req) {
  req.session.adminSessionRef ??= randomBytes(12).toString('base64url');
  return req.session.adminSessionRef;
}

// Records the first time in a Super Admin sign-in that a business is viewed (its workspace or its page in the
// Super Admin area): who (user_id), which business, when (created_at), the sign-in reference, where and the IP.
// Only for a verified Super Admin; repeated views in the same sign-in are not logged again. The unique index and
// the guard in migrations/089_admin_view_log.sql also make duplicates, rewrites and deletions impossible.
export async function logAdminView(pool, req, businessId, where) {
  if (!adminVerified(req)) return;
  const ref = adminSessionRef(req);
  const key = Number(businessId);
  req.session.adminVisits ??= [];
  if (req.session.adminVisits.includes(key)) return;
  await pool.query(
    `INSERT INTO audit_log (business_id, user_id, action, details, ip)
     VALUES ($1, $2, 'admin.workspace_opened', $3, $4)
     ON CONFLICT (user_id, business_id, (details->>'session_ref')) WHERE action = 'admin.workspace_opened' DO NOTHING`,
    [key, req.session.userId, JSON.stringify({ session_ref: ref, where, path: String(req.originalUrl ?? '').split('?')[0].slice(0, 200) }), req.ip ?? null]);
  req.session.adminVisits.push(key);
}
