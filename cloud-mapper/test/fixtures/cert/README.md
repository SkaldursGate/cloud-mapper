# Test-only certificates

Invented, self-signed, made with openssl for `test/credentials.test.js` (2026-11-27). They sign
into nothing: no app registration anywhere holds them. Never use them for anything else.

- `cert.pem`: the certificate alone (`CN=cloud-mapper-test-only, O=invented fixture`), to verify
  signatures in the tests.
- `test-cert.pem`: certificate and its unencrypted PKCS#8 private key, in one file.
- `test-cert-encrypted.pem`: the same certificate, with the key encrypted (passphrase
  `test-only-passphrase`).
- `other-key.pem`: an unrelated key, for the "key does not match the certificate" case.
