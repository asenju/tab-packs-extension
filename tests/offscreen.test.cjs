const test = require('node:test');
const assert = require('node:assert/strict');

const offscreen = require('../offscreen.js');

test('copyText selects the hidden textarea and runs the browser copy command', () => {
  const calls = [];
  const textarea = {
    value: '',
    focus() {
      calls.push('focus');
    },
    select() {
      calls.push('select');
    }
  };
  const documentApi = {
    getElementById(id) {
      assert.equal(id, 'clipboard-buffer');
      return textarea;
    },
    execCommand(command) {
      calls.push(command);
      return true;
    }
  };

  assert.equal(offscreen.copyText('https://example.com', documentApi), true);
  assert.deepEqual(calls, ['focus', 'select', 'copy']);
  assert.equal(textarea.value, '');
});

test('register handles only clipboard messages addressed to the offscreen document', () => {
  let listener;
  const chromeApi = {
    runtime: {
      onMessage: {
        addListener(nextListener) {
          listener = nextListener;
        }
      }
    }
  };
  const documentApi = {
    getElementById() {
      return { value: '', focus() {}, select() {} };
    },
    execCommand() {
      return true;
    }
  };

  offscreen.register(chromeApi, documentApi);
  const responses = [];
  listener(
    { target: 'offscreen', type: 'copy-tab-urls', text: 'https://example.com' },
    {},
    (response) => responses.push(response)
  );

  assert.deepEqual(responses, [{ ok: true }]);
});

test('offscreen ignores worker messages, replies to failed copies and wipes clipboard text', () => {
  let listener;
  const chromeApi = { runtime: { onMessage: { addListener(fn) { listener = fn; } } } };
  const buffer = { value: '', focus() {}, select() {} };
  const doc = { getElementById: () => buffer, execCommand: () => false };
  offscreen.register(chromeApi, doc);
  const responses = [];
  const send = (msg) => listener(msg, {}, response => responses.push(response));
  assert.equal(send({action: 'copyTabLinks'}), false);
  assert.equal(responses.length, 0);
  assert.equal(send({target:'offscreen', type:'copy-tab-urls', text:'secret'}), true);
  assert.equal(responses[0].ok, false);
  assert.equal(buffer.value, '');
  doc.execCommand = () => { throw Error('Clipboard error'); };
  send({target:'offscreen', type:'copy-tab-urls', text:'secret'});
  assert.equal(responses[1].error, 'Clipboard error');
  assert.equal(buffer.value, '');
});
