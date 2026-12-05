// Text formatting kept in a page's Markdown: which tags are read as formatting, and how each
// place that shows Markdown draws them. The editor's own round trip is in tests/e2e/format.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import markdownit from 'markdown-it';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { markOpen, readTag, spanOpen, stripFormat } from '../shared/format.ts';
import { remarkFormat } from '../src/features/format/remarkFormat.ts';
import { formatTagsPlugin } from '../src/features/format/extensions.ts';

test('only our tags, with only the named values, count as formatting', () => {
  assert.deepEqual(readTag('<u>x')?.tag, { tag: 'u', close: false });
  assert.deepEqual(readTag('<span style="color: red; font-size: large">')?.tag, {
    tag: 'span',
    close: false,
    color: 'red',
    size: 'large',
  });
  assert.deepEqual(readTag('<mark style="background-color: green">')?.tag, {
    tag: 'mark',
    close: false,
    color: 'green',
  });
  assert.deepEqual(readTag('<div align="center">')?.tag, {
    tag: 'div',
    close: false,
    align: 'center',
  });
  for (const other of [
    '<script>',
    '<u onclick="x">',
    '<span style="color: #ff0000">',
    '<span style="color: red; background: url(x)">',
    '<span style="position: fixed">',
    '<span>',
    '<mark style="background-color: black">',
    '<div align="center" onmouseover="x">',
    '<div>',
    '<img src=x>',
    '<a href="javascript:alert(1)">',
  ])
    assert.equal(readTag(other), null, other);
});

test('spans and marks are written back in one form', () => {
  assert.equal(spanOpen('blue', null), '<span style="color: blue">');
  assert.equal(spanOpen('blue', 'x-large'), '<span style="color: blue; font-size: x-large">');
  assert.equal(spanOpen('chartreuse', null), '');
  assert.equal(markOpen(null), '<mark>');
  assert.equal(markOpen('yellow'), '<mark>');
  assert.equal(markOpen('pink'), '<mark style="background-color: pink">');
});

test('snippets and search see the words without the tags', () => {
  assert.equal(
    stripFormat('A <u>big</u> <span style="color: red">red</span> <mark>note</mark> <b>x</b>'),
    'A big red note <b>x</b>',
  );
});

test('the editor reads our tags and leaves other HTML as text', () => {
  const md = markdownit({ html: false });
  formatTagsPlugin(md as never);
  formatTagsPlugin(md as never); // set up again on every parse; added once
  const html = md.render(
    [
      'Plain <u>under **bold**</u> <span style="color: red; font-size: large">red</span> <mark style="background-color: blue">hi</mark> <script>x</script>',
      '',
      '<div align="center">',
      '',
      '# Title',
      '',
      '</div>',
    ].join('\n'),
  );
  assert.match(html, /<u>under <strong>bold<\/strong><\/u>/);
  assert.match(html, /<span data-color="red" data-size="large">red<\/span>/);
  assert.match(html, /<mark data-color="blue">hi<\/mark>/);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.match(html, /<div data-align="center">\s*<h1>Title<\/h1>\s*<\/div>/);
});

const render = (text: string) =>
  renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkFormat] }, text),
  );

test('read-only Markdown (slides presented, previews) draws the same formatting', () => {
  const html = render(
    [
      'A <u>big **deal**</u>, <span style="color: green">green</span>, <mark>marked</mark>, <em>x</em>',
      '',
      '<div align="right">',
      '',
      'Right one',
      '',
      '## Right two',
      '',
      '</div>',
      '',
      'Back to left <u>unclosed',
    ].join('\n'),
  );
  assert.match(html, /<u>big <strong>deal<\/strong><\/u>/);
  assert.match(html, /<span data-color="green">green<\/span>/);
  assert.match(html, /<mark>marked<\/mark>/);
  assert.match(html, /&lt;em&gt;x&lt;\/em&gt;/);
  assert.match(html, /<p class="align-right">Right one<\/p>/);
  assert.match(html, /<h2 class="align-right">Right two<\/h2>/);
  assert.match(html, /<p>Back to left &lt;u&gt;unclosed<\/p>/);
  assert.doesNotMatch(html, /div/);
});
