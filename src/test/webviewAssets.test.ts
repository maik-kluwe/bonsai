import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { readdirSync } from 'fs';
import * as path from 'path';
import { DETAILS_SCRIPTS, MAIN_SCRIPTS, REBASE_SCRIPTS, REFS_SCRIPTS, scriptTags } from '../views/webviewAssets';

const media = path.join(__dirname, '..', '..', 'media');

describe('webview scripts', () => {
  test('every script in media/ is loaded by a page, and every loaded script exists', () => {
    const files = readdirSync(media).filter(f => f.endsWith('.js')).sort();
    assert.deepEqual([...new Set([...MAIN_SCRIPTS, ...REBASE_SCRIPTS, ...REFS_SCRIPTS, ...DETAILS_SCRIPTS])].sort(), files);
  });
  test('the details tab loads the pane of the graph view and what it draws with, and detailsview.js last; nothing else of the graph view', () => {
    assert.equal(DETAILS_SCRIPTS[DETAILS_SCRIPTS.length - 1], 'detailsview.js');
    for (const helper of ['details.js', 'detailspane.js', 'look.js', 'diffhtml.js', 'imagediff.js', 'menus.js']) {
      assert.ok(DETAILS_SCRIPTS.includes(helper as never), helper);
      assert.ok((MAIN_SCRIPTS as readonly string[]).includes(helper), `${helper} in the graph view as well`);
    }
    assert.ok(!DETAILS_SCRIPTS.includes('main.js' as never) && !(MAIN_SCRIPTS as readonly string[]).includes('detailsview.js'));
  });
  test('main.js comes last, after the helpers it uses', () => {
    assert.equal(MAIN_SCRIPTS[MAIN_SCRIPTS.length - 1], 'main.js');
    assert.ok(MAIN_SCRIPTS.indexOf('look.js') < MAIN_SCRIPTS.indexOf('main.js'));
  });
  test('the view of the refs loads the tree, the menus, the icons and the escaping, and refsview.js last; nothing of the graph view', () => {
    assert.equal(REFS_SCRIPTS[REFS_SCRIPTS.length - 1], 'refsview.js');
    for (const helper of ['reftree.js', 'menus.js', 'icons.js', 'diffhtml.js']) assert.ok(REFS_SCRIPTS.includes(helper as never), helper);
    assert.ok(!REFS_SCRIPTS.includes('main.js' as never) && !(MAIN_SCRIPTS as readonly string[]).includes('refsview.js'));
  });
  test('scriptTags writes one tag per file with the nonce', () => {
    assert.equal(scriptTags(['a.js', 'b.js'], 'N', f => `x/${f}`), '  <script nonce="N" src="x/a.js"></script>\n  <script nonce="N" src="x/b.js"></script>');
  });
});
