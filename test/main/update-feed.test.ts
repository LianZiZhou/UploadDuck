import { expect, test } from 'vitest'
import { insecureFeed, plainText } from '../../src/main/update-feed.ts'

test('accepts update servers without encryption on this computer only', () => {
  for (const config of [
    'provider: github\nowner: someone\nrepo: duck\nupdaterCacheDirName: x\n', 'provider: github\nhost: git.example.net\nowner: a\nrepo: b', 'provider: generic\nurl: https://updates.example.net/',
    'url: http://127.0.0.1:8080/x', 'provider: github\nprotocol: http\nhost: localhost:8080\nowner: a',
  ]) expect(insecureFeed(config), config).toBe(false)
  for (const config of [
    'url: http://updates.example.net/', 'provider: generic\nurl: "HTTP://updates.example.net/"', 'url: http://localhost.example.net/', "url: 'http://127.0.0.1.example.net/'",
    'provider: github\nprotocol: http\nhost: git.example.net\nowner: a', 'provider: github\nowner: a\nprotocol: "http"\n',
  ]) expect(insecureFeed(config), config).toBe(true)
})

test('shows the release notes of GitHub as text', () => {
  const html = `<h2>What's Changed</h2>\n<ul>\n<li>Faster &amp; smaller by <a class="user-mention" href="https://github.com/a">@a</a> in <a href="https://github.com/x/y/pull/1">#1</a></li>\n<li>Files named <code>&lt;b&gt;&#39;x&#x27;.txt</code></li>\n</ul>\n<p>First line<br>\nsecond line</p>\n<p><strong>Full Changelog</strong>: <a href="https://github.com/x/y/compare/v1...v2"><tt>v1...v2</tt></a></p>`
  expect(plainText(html)).toBe("What's Changed\n\n• Faster & smaller by @a in #1\n• Files named <b>'x'.txt\n\nFirst line\nsecond line\n\nFull Changelog: v1...v2")
  expect(plainText('Plain text\n- a < b\n')).toBe('Plain text\n- a < b')
  expect(plainText('')).toBe('')
  expect(plainText('<p>&unknown; &#99999999999;</p>')).toBe('&unknown; \u{10ffff}')
})
