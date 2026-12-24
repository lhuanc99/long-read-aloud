import test from "node:test";
import assert from "node:assert/strict";
import { publicIPv4, validateURL } from "./safety.js";
test("private and reserved IP ranges are excluded", () => {
  for (const ip of ["0.0.0.0","127.0.0.1","10.0.0.1","172.16.0.1","192.168.1.1","169.254.169.254","100.64.0.1","198.18.0.1","224.0.0.1","255.255.255.255","::1","::ffff:127.0.0.1"]) assert.equal(publicIPv4(ip), false, ip);
  assert.equal(publicIPv4("93.184.216.34"), true);
});
test("unsafe URL forms blocked before requests", () => {
  for (const url of ["http://localhost","http://127.1","http://2130706433","http://0x7f000001","http://[::1]","http://user:password@example.org","http://example.org:8080","file:///etc/passwd","https://169.254.169.254"]) assert.throws(() => validateURL(url), undefined, url);
  assert.equal(validateURL("https://example.org/article").hostname, "example.org");
});
