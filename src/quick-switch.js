'use strict';

// Matching for the ⌘J quick switcher (Eagle's quick-search-modal) and the
// sidebar's 筛选 box (Eagle's filterSidebarItem): folder,
// tag and smart folder names are ranked by Eagle's string_score against the
// name and each of its pinyin readings, and the matched letters are bolded
// with Eagle's fuzzy_match. Eagle also folds traditional into simplified
// Chinese first (chineseConvert.tw2cn); MultiView has no such table, so a
// simplified keyword does not reach a traditional name except by pinyin.
(function exposeQuickSwitch(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVQuickSwitch = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  const pinyinlite = (() => {
    if (typeof window !== 'undefined' && typeof window.pinyinlite === 'function') return window.pinyinlite;
    if (typeof module === 'object' && module.exports) {
      const fs = require('node:fs');
      const path = require('node:path');
      const sandbox = {};
      require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname, 'vendor', 'pinyinlite_full.min.js'), 'utf8'), sandbox);
      return sandbox.pinyinlite;
    }
    return null;
  })();

  // Strip accents and fold case, as Eagle does before scoring and bolding.
  function fold(text) {
    return String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  }

  // Eagle's my_modules/cartesian-product: at most `length` (10) combinations.
  function cartesianProduct(elements, length = 10) {
    const end = elements.length - 1;
    const result = [];
    const addTo = (current, start) => {
      const first = elements[start];
      for (let i = 0; i < first.length; ++i) {
        const copy = current.slice();
        copy.push(first[i]);
        if (result.length >= length) break;
        if (start === end) result.push(copy);
        else addTo(copy, start + 1);
      }
    };
    if (elements.length) addTo([], 0);
    else result.push([]);
    return result;
  }

  // String.prototype.score from Eagle's bundle, without fuzziness: every
  // letter of the word must appear in order, or the score is 0.
  function score(string, word) {
    if (string === word) return 1;
    if (word === '') return 0;
    const lString = string.toLowerCase();
    const lWord = word.toLowerCase();
    let runningScore = 0;
    let startAt = 0;
    for (let i = 0; i < word.length; i += 1) {
      const idxOf = lString.indexOf(lWord[i], startAt);
      if (idxOf === -1) return 0;
      let charScore;
      if (startAt === idxOf) {
        charScore = 0.7;
      } else {
        charScore = 0.1;
        if (string[idxOf - 1] === ' ') charScore += 0.8;
      }
      if (string[idxOf] === word[i]) charScore += 0.1;
      runningScore += charScore;
      startAt = idxOf + 1;
    }
    let finalScore = 0.5 * (runningScore / string.length + runningScore / word.length);
    if (lWord[0] === lString[0] && finalScore < 0.85) finalScore += 0.15;
    return finalScore;
  }

  // The name and up to ten of its pinyin readings, as Eagle builds them; long
  // names or keywords are matched on the name alone.
  function searchStrings(name, keyword) {
    const folded = fold(name);
    if (keyword.length >= 30 || String(name ?? '').length >= 30 || !pinyinlite) return [folded];
    const readings = cartesianProduct(pinyinlite(folded, { keepUnrecognized: true }).filter(p => p.length > 0))
      .map(item => item.join(' '));
    return [folded, ...new Set(readings)];
  }

  function scored(entries, keyword, nameOf) {
    const word = fold(keyword).replace(/ /g, '');
    return entries
      .map((entry, index) => ({
        entry,
        index,
        score: Math.max(...searchStrings(nameOf(entry), keyword).map(text => score(text, word)))
      }))
      .filter(match => match.score > 0);
  }

  // Entries whose name scores above 0, best first (ties keep list order).
  // Without a keyword the list is returned as it is.
  function rank(entries, keyword, nameOf = entry => entry.name) {
    const list = Array.isArray(entries) ? entries : [];
    if (!keyword) return list.slice();
    return scored(list, keyword, nameOf)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map(match => match.entry);
  }

  // The same matching in list order: the sidebar's 筛选 box (Eagle's
  // filterSidebarItem) keeps the tree order instead of ranking.
  function filter(entries, keyword, nameOf = entry => entry.name) {
    const list = Array.isArray(entries) ? entries : [];
    if (!keyword) return list.slice();
    return scored(list, keyword, nameOf).map(match => match.entry);
  }

  // Eagle's fuzzy_match: the letters of the keyword found in order in the
  // text, as runs of { text, bold }. Null when they are not all there (a
  // name matched by its pinyin is then shown unbolded).
  function highlight(text, keyword) {
    const source = String(text ?? '');
    const search = fold(keyword).replace(/ /g, '');
    if (!search) return [{ text: source, bold: false }];
    const normalized = fold(source);
    const runs = [];
    let position = 0;
    for (let n = 0; n < source.length; n++) {
      const bold = position < search.length && normalized[n] === search[position];
      if (bold) position += 1;
      const last = runs.at(-1);
      if (last && last.bold === bold) last.text += source[n];
      else runs.push({ text: source[n], bold });
    }
    return position === search.length ? runs : null;
  }

  return { fold, cartesianProduct, score, searchStrings, rank, filter, highlight };
});
