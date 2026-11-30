import {randomBytes} from 'node:crypto';

/** A different unguessable password for every test account, never printed by this module. */
export function createLoadtestPassword() {return randomBytes(24).toString('base64url');}

/** Validate a destructive load-test target without attempting any network calls. */
export function validateLoadtestTarget(raw,allowRemote) {
  let url;
  try {url=new URL(raw);} catch {throw new Error('BASE_URL يجب أن يكون عنوان HTTP أو HTTPS صحيحًا.');}
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('BASE_URL يجب أن يكون HTTP أو HTTPS دون بيانات دخول أو query أو fragment.');
  }
  const remote=!['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (remote && !allowRemote) throw new Error('رفض اختبار سيرفر غير محلي. استخدم قاعدة تجربة منفصلة وALLOW_REMOTE_WRITE_TEST=yes صراحةً.');
  return {base:url.toString().replace(/\/+$/,''),remote};
}
