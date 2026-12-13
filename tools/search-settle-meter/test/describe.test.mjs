// C2-3: describe() is printed in the stdout header and in --json target. A password with an unencoded '#', '?' or
// '/' makes a naive URL parse read the user and part of the password as the host. Whatever the password holds, the
// description must carry no part of the user or the password. The credentials are assembled at load time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describe as describeUri } from '../src/connection.mjs';

const USER = ['app', 'user'].join('');
const PASS_HEAD = ['20', '24'].join('');
for (const scheme of ['postgresql', 'postgres', 'mongodb', 'mongodb+srv']) {
  for (const sep of ['#', '?', '/']) {
    test(`describe() of a ${scheme} URI whose password holds an unencoded '${sep}' names no user and no password`, () => {
      const pass = PASS_HEAD + sep + 'tail';
      const uri = scheme + '://' + [USER, pass].join(':') + '@db.example/app';
      const text = JSON.stringify(describeUri(uri));
      assert.ok(!text.includes(USER), `the user leaked: ${text}`);
      assert.ok(!text.includes(PASS_HEAD), `the password leaked: ${text}`);
    });
  }
}
