// Composer uses the native iiZm matcher and VaJ5/oC9a section ranking.
// Keep this local: command palette and QuickOpen have a different search contract.
interface MatchFragment { startOffset: number; endOffset: number; }
const NO_MATCH = -2147483648;
const PATH_SEPARATORS = ["/", "\\"];
const isUpper = (value: string) => value.toUpperCase() === value && value.toLowerCase() !== value;
const isLower = (value: string) => value.toLowerCase() === value && value.toUpperCase() !== value;
const isDigit = (value: string) => value >= "0" && value <= "9";
const isWordCharacter = (value: string) => /[a-z0-9]/i.test(value);
const isWildcard = (value: string) => value === " " || value === "*";
const isWordStart = (name: string, at: number): boolean => {
  if (at < 0 || at >= name.length || !isWordCharacter(name[at])) return false;
  if (at === 0) return true;
  const before = name[at - 1], current = name[at];
  return !isWordCharacter(before) || (isUpper(current)
    ? !isUpper(before) || at + 1 < name.length && isLower(name[at + 1]) : isDigit(current));
};
const prependFragment = (fragments: MatchFragment[], at: number, length: number): MatchFragment[] => {
  if (!fragments.length) return [{ startOffset: at, endOffset: at + length }];
  const last = fragments[fragments.length - 1];
  if (last.startOffset === at + length) fragments[fragments.length - 1] = { startOffset: at, endOffset: last.endOffset };
  else fragments.push({ startOffset: at, endOffset: at + length });
  return fragments;
};

class ComposerMinusculeMatcher {
  private patternChars: string[];
  private lowerCase: boolean[];
  private upperCase: boolean[];
  private wordSeparator: boolean[];
  private toUpperCase: string[];
  private toLowerCase: string[];
  private mixedCase: boolean;
  private hasDots: boolean;
  private meaningfulCharacters: string[];
  private minimumNameLength: number;
  private failedMatchStates = new Set<number>();

  constructor(pattern: string) {
    this.patternChars = (pattern.endsWith("* ") ? pattern.slice(0, -2) : pattern).split("");
    this.lowerCase = []; this.upperCase = []; this.wordSeparator = [];
    this.toUpperCase = []; this.toLowerCase = [];
    let seenMeaningful = false, seenLower = false, lowerThenUpper = false, hasDots = false;
    const meaningfulCharacters: string[] = [];
    for (const char of this.patternChars) {
      const upper = isUpper(char), lower = isLower(char);
      if (lower) seenLower = true;
      if (char === ".") hasDots = true;
      if (seenMeaningful && upper) lowerThenUpper = true;
      if (!isWildcard(char)) { seenMeaningful = true; meaningfulCharacters.push(char.toLowerCase(), char.toUpperCase()); }
      this.wordSeparator.push(char.trim().length === 0 || "_-:+./\\".includes(char));
      this.upperCase.push(upper); this.lowerCase.push(lower);
      this.toUpperCase.push(char.toUpperCase()); this.toLowerCase.push(char.toLowerCase());
    }
    this.hasDots = hasDots; this.mixedCase = seenLower && lowerThenUpper;
    this.meaningfulCharacters = meaningfulCharacters; this.minimumNameLength = meaningfulCharacters.length / 2;
  }

  match(name: string): MatchFragment[] | null {
    if (name.length < this.minimumNameLength) return null;
    if (this.patternChars.length > 100) {
      const startsWithWildcard = this.isPatternChar(0, "*");
      const pattern = this.patternChars.filter(char => char !== "*").join("");
      if (name.length < pattern.length) return null;
      const at = startsWithWildcard ? name.toLowerCase().indexOf(pattern.toLowerCase())
        : name.slice(0, pattern.length).toLowerCase() === pattern.toLowerCase() ? 0 : -1;
      return at < 0 ? null : [{ startOffset: at, endOffset: at + pattern.length }];
    }
    let matched = 0;
    for (let at = 0; at < name.length && matched < this.meaningfulCharacters.length; at++) {
      if (name[at] !== this.meaningfulCharacters[matched] && name[at] !== this.meaningfulCharacters[matched + 1]) continue;
      const penultimate = this.patternChars.length - 2;
      if (matched === this.meaningfulCharacters.length - 2 && penultimate >= 0 && isWordCharacter(this.patternChars[penultimate + 1])
        && !this.isWildcard(penultimate) && (at === 0 || !this.charEquals(this.patternChars[penultimate], penultimate, name[at - 1]))
        && !isWordStart(name, at)) continue;
      matched += 2;
    }
    if (matched < 2 * this.minimumNameLength) return null;
    this.failedMatchStates.clear();
    return this.matchWildcards(name, 0, 0)?.reverse() ?? null;
  }

  matchingDegree(name: string, fragments: MatchFragment[]): number {
    if (!fragments.length) return 0;
    const first = fragments[0], startsAtBeginning = first.startOffset === 0;
    let caseScore = 0, patternAt = -1, skippedWords = 0, nextBoundary = 0, uppercaseBoundary = false;
    for (const fragment of fragments) for (let at = fragment.startOffset; at < fragment.endOffset; at++) {
      const newFragment = at === fragment.startOffset && fragment !== first;
      let boundary = false;
      while (nextBoundary <= at) {
        if (nextBoundary === at) boundary = true;
        else if (newFragment) skippedWords++;
        if (nextBoundary < name.length && isDigit(name[nextBoundary])) nextBoundary++;
        else {
          let next = name.length + 1;
          for (let candidate = nextBoundary + 1; candidate < name.length; candidate++) if (isWordStart(name, candidate)) { next = candidate; break; }
          nextBoundary = next;
        }
      }
      const char = name[at];
      let nextPattern = -1;
      for (let candidate = patternAt + 1; candidate < this.patternChars.length; candidate++) {
        if (this.patternChars[candidate] === char.toLowerCase() || this.patternChars[candidate] === char.toUpperCase()) { nextPattern = candidate; break; }
      }
      patternAt = nextPattern;
      if (patternAt < 0) break;
      if (boundary) uppercaseBoundary = char === this.patternChars[patternAt] && this.upperCase[patternAt];
      caseScore += newFragment && boundary && this.lowerCase[patternAt] ? -10
        : char === this.patternChars[patternAt] ? this.upperCase[patternAt] ? 50 : Number(boundary)
        : boundary || this.lowerCase[patternAt] && uppercaseBoundary ? -1 : 0;
    }
    const at = first.startOffset;
    const crossesPath = PATH_SEPARATORS.some(separator => name.slice(0, at).includes(separator));
    const startsWord = at === 0 || isWordStart(name, at) && !isWordStart(name, at - 1);
    const endsAtEnd = fragments[fragments.length - 1].endOffset === name.length;
    return 1000 * Number(startsWord) + caseScore - fragments.length - 10 * skippedWords
      + 2 * Number(!crossesPath) + Number(startsAtBeginning) + Number(endsAtEnd);
  }

  private matchWildcards(name: string, patternAt: number, nameAt: number): MatchFragment[] | null {
    if (nameAt < 0) return null;
    if (!this.isWildcard(patternAt)) return patternAt === this.patternChars.length ? [] : this.matchFragment(name, patternAt, nameAt);
    do { patternAt++; } while (this.isWildcard(patternAt));
    if (patternAt === this.patternChars.length) {
      if (this.trailingSpace() && nameAt !== name.length && (patternAt < 2 || !this.upperCase[patternAt - 2] && !isDigit(this.patternChars[patternAt - 2]))) {
        const spaceAt = name.indexOf(" ", nameAt);
        return spaceAt < 0 ? null : [{ startOffset: spaceAt, endOffset: spaceAt + 1 }];
      }
      return [];
    }
    return this.matchSkippingWords(name, patternAt, this.nextOccurrence(name, nameAt, patternAt), true);
  }

  private matchSkippingWords(name: string, patternAt: number, nameAt: number, allowSpecialCharacters: boolean): MatchFragment[] | null {
    if (nameAt < 0) return null;
    const state = (patternAt * (name.length + 1) + nameAt) * 2 + Number(allowSpecialCharacters);
    if (this.failedMatchStates.has(state)) return null;
    let at = nameAt, longest = 0;
    while (at >= 0) {
      const startsFragment = !this.upperCase[patternAt] || isUpper(name[at]) || isWordStart(name, at) || !this.mixedCase;
      const length = startsFragment ? this.maxMatchingFragment(name, patternAt, at) : 0;
      if (length > longest || at + length === name.length && this.trailingSpace()) {
        if (!this.isMiddleMatch(name, patternAt, at)) longest = length;
        const fragments = this.matchInsideFragment(name, patternAt, at, length);
        if (fragments !== null) return fragments;
      }
      const next = this.nextOccurrence(name, at + 1, patternAt);
      at = allowSpecialCharacters ? next : this.checkSpecialCharacters(name, at + 1, next, patternAt);
    }
    this.failedMatchStates.add(state);
    return null;
  }

  private nextOccurrence(name: string, at: number, patternAt: number): number {
    return this.isPatternChar(patternAt - 1, "*") || this.wordSeparator[patternAt]
      ? this.indexOfIgnoreCase(name, at, patternAt) : this.indexOfWordStart(name, patternAt, at);
  }
  private checkSpecialCharacters(name: string, from: number, to: number, patternAt: number): number {
    return to < 0 || this.hasDots && !this.isPatternChar(patternAt - 1, ".") && name.slice(from, to).includes(".") ? -1 : to;
  }
  private charEquals(patternChar: string, patternAt: number, nameChar: string): boolean {
    return patternChar === nameChar || this.toLowerCase[patternAt] === nameChar || this.toUpperCase[patternAt] === nameChar;
  }
  private matchFragment(name: string, patternAt: number, nameAt: number): MatchFragment[] | null {
    const length = this.maxMatchingFragment(name, patternAt, nameAt);
    return length === 0 ? null : this.matchInsideFragment(name, patternAt, nameAt, length);
  }
  private maxMatchingFragment(name: string, patternAt: number, nameAt: number): number {
    if (nameAt >= name.length || !this.charEquals(this.patternChars[patternAt], patternAt, name[nameAt])) return 0;
    let length = 1;
    while (nameAt + length < name.length && patternAt + length < this.patternChars.length) {
      const char = name[nameAt + length];
      if (!this.charEquals(this.patternChars[patternAt + length], patternAt + length, char)) {
        if (isDigit(this.patternChars[patternAt + length]) && isDigit(this.patternChars[patternAt + length - 1]) && isDigit(char)) return 0;
        break;
      }
      length++;
    }
    return length;
  }
  private matchInsideFragment(name: string, patternAt: number, nameAt: number, length: number): MatchFragment[] | null {
    const minimum = this.isMiddleMatch(name, patternAt, nameAt) ? 3 : 1;
    for (let prefix = minimum; prefix < length; prefix++) if (this.upperCase[patternAt + prefix] && this.patternChars[patternAt + prefix] !== name[nameAt + prefix]) {
      const further = this.matchWildcards(name, patternAt + prefix, this.indexOfWordStart(name, patternAt + prefix, nameAt + prefix));
      if (further !== null) return prependFragment(further, nameAt, prefix);
    }
    if (patternAt + length >= this.patternChars.length) return [{ startOffset: nameAt, endOffset: nameAt + length }];
    for (let prefix = length; prefix >= minimum || prefix > 0 && this.isWildcard(patternAt + prefix); prefix--) {
      let fragments: MatchFragment[] | null = null;
      if (this.isWildcard(patternAt + prefix)) fragments = this.matchWildcards(name, patternAt + prefix, nameAt + prefix);
      else {
        const next = this.checkSpecialCharacters(name, nameAt + prefix, this.nextOccurrence(name, nameAt + prefix + 1, patternAt + prefix), patternAt + prefix);
        if (next >= 0) fragments = this.matchSkippingWords(name, patternAt + prefix, next, false);
      }
      if (fragments !== null) return prependFragment(fragments, nameAt, prefix);
    }
    return null;
  }
  private isMiddleMatch(name: string, patternAt: number, nameAt: number): boolean {
    return this.isPatternChar(patternAt - 1, "*") && !this.isWildcard(patternAt + 1) && isWordCharacter(name[nameAt]) && !isWordStart(name, nameAt);
  }
  private indexOfWordStart(name: string, patternAt: number, nameAt: number): number {
    if (nameAt >= name.length || this.mixedCase && this.lowerCase[patternAt] && !(patternAt > 0 && this.wordSeparator[patternAt - 1])) return -1;
    const punctuation = !isWordCharacter(this.patternChars[patternAt]);
    while (true) {
      nameAt = this.indexOfIgnoreCase(name, nameAt, patternAt);
      if (nameAt < 0 || punctuation || isWordStart(name, nameAt)) return nameAt;
      nameAt++;
    }
  }
  private indexOfIgnoreCase(name: string, at: number, patternAt: number): number {
    for (; at < name.length; at++) if (name[at] === this.toUpperCase[patternAt] || name[at] === this.toLowerCase[patternAt]) return at;
    return -1;
  }
  private isWildcard(at: number): boolean { return at >= 0 && at < this.patternChars.length && isWildcard(this.patternChars[at]); }
  private isPatternChar(at: number, char: string): boolean { return at >= 0 && at < this.patternChars.length && this.patternChars[at] === char; }
  private trailingSpace(): boolean { return this.isPatternChar(this.patternChars.length - 1, " "); }
}

export function composerSuggestionMatcher(query: string): (name: string) => number {
  const trimmed = query.trim();
  if (!trimmed) return () => 0;
  const hasPath = PATH_SEPARATORS.some(separator => trimmed.includes(separator));
  let pattern = `*${trimmed}`;
  if (hasPath) for (const separator of PATH_SEPARATORS) pattern = pattern.split(separator).join("*\0*");
  const main = new ComposerMinusculeMatcher(pattern);
  let lastSeparator = -1;
  for (const separator of PATH_SEPARATORS) {
    const at = trimmed.lastIndexOf(separator);
    if (at >= 0 && at < trimmed.length - 1) lastSeparator = Math.max(lastSeparator, at);
  }
  const basename = trimmed.slice(lastSeparator + 1);
  const fallback = hasPath && basename !== trimmed ? new ComposerMinusculeMatcher(basename) : null;
  return name => {
    let normalized = name;
    if (hasPath) for (const separator of PATH_SEPARATORS) normalized = normalized.split(separator).join("\0");
    let matcher = main, fragments = main.match(normalized);
    if (fragments === null && fallback) { matcher = fallback; fragments = fallback.match(normalized); }
    const degree = fragments === null ? NO_MATCH : matcher.matchingDegree(normalized, fragments)
      + (fragments.length && fragments[0].startOffset === 0 ? 10000 : 0);
    if (degree === NO_MATCH) return 0;
    const score = 10 * degree - name.length;
    return score <= 0 ? 1 : score;
  };
}

export interface ComposerSuggestionCandidate<T> {
  key: string;
  label: string;
  detail?: string;
  searchTerms?: readonly string[];
  searchKeywords?: readonly string[];
  group?: string;
  value: T;
}
export interface ComposerSuggestionSection<T> {
  id: string;
  title?: string;
  showTitle?: boolean;
  queryMatchMode?: "source-ranked";
  items: ComposerSuggestionCandidate<T>[];
}
const scoreCandidate = <T>(item: ComposerSuggestionCandidate<T>, match: (name: string) => number) => Math.max(match(item.label),
  ...item.searchTerms?.map(match) ?? []);

function rankWorkPlugins<T>(items: ComposerSuggestionCandidate<T>[], query: string, locale: string): ComposerSuggestionCandidate<T>[] {
  // oC9a delegates plugin ranking to LQlv, including locale word boundaries.
  const pattern = query.trim().toLocaleLowerCase();
  if (!pattern) return items;
  const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(locale, { granularity: "word" }) : null;
  const score = (input: string): number => {
    const name = input.toLowerCase();
    if (pattern.length > name.length || !name.includes(pattern[0]) || !name.includes(pattern[pattern.length - 1])) return 0;
    const positions: number[] = [];
    for (let at = 0, matched = 0; at < name.length && matched < pattern.length; at++) if (name[at] === pattern[matched]) { positions.push(at); matched++; }
    if (positions.length !== pattern.length) return 0;
    for (let at = positions.length - 2; at >= 0; at--) {
      const next = positions[at + 1] - 1;
      if (positions[at] < next && name[next] === pattern[at]) positions[at] = next;
    }
    const segments = segmenter?.segment(name);
    const isBoundary = (at: number) => {
      const segment = segments?.containing(at);
      return segment?.isWordLike === true && (segment.index === at || segment.segment[at - segment.index - 1] === "_");
    };
    let consecutive = 0, gaps = 0, boundaries = Number(isBoundary(positions[0]));
    for (let at = 1; at < positions.length; at++) {
      const distance = positions[at] - positions[at - 1];
      if (distance === 1) consecutive++;
      else { gaps += distance - 1; boundaries += Number(isBoundary(positions[at])); }
    }
    return 5 * positions.length + 10 * consecutive + 5 * Number(positions[0] === 0) + 15 * boundaries - 5 * gaps - .2 * positions[0];
  };
  return items.map(item => ({ item, connect: item.key.startsWith("plugin-connect:"),
    score: Math.max(0, ...[item.detail ? `${item.label} ${item.detail}` : item.label, ...item.searchTerms ?? []].map(score)),
    keywordScore: Math.max(0, ...item.searchKeywords?.map(score) ?? []) }))
    .filter(item => item.score > 0 || item.keywordScore > 0)
    .sort((left, right) => Number(left.connect) - Number(right.connect) || right.score - left.score || right.keywordScore - left.keywordScore)
    .slice(0, 50).map(item => item.item);
}

const WORK_PRIMARY_KEYS = ["chatgpt-context:add-photos", "chatgpt-context:add-files", "context-action:pick-local-files",
  "chatgpt-context:add-library-files", "chatgpt-context:create-image", "context-action:record-audio", "chatgpt-context:upgrade-to-plus",
  "chatgpt-context:add-browser-tabs", "chatgpt-context:web-search", "command:project", "chatgpt-context:camera"];

export function rankComposerSuggestions<T>(sections: ComposerSuggestionSection<T>[], query: string,
  leadingItems: ComposerSuggestionCandidate<T>[] = [], rankingContext: "code" | "work" = "code", locale = "en",
  hasSource = false): ComposerSuggestionSection<T>[] {
  const trimmed = query.trim(), match = composerSuggestionMatcher(query);
  if (rankingContext === "work") {
    const skills = leadingItems.filter(item => item.key.startsWith("command:browser-skill-") || item.key.startsWith("command:skill:"));
    const pluginActions = leadingItems.filter(item => item.key.startsWith("command:chatgpt-system-hint:") || item.key === "command:sketch");
    const actions = leadingItems.filter(item => !skills.includes(item) && !pluginActions.includes(item));
    const pluginKeys = new Set<string>();
    const plugins = [...pluginActions, ...sections.filter(section => section.id === "plugins").flatMap(section => section.items)]
      .filter(item => { if (pluginKeys.has(item.key)) return false; pluginKeys.add(item.key); return true; });
    const context = sections
      .filter(section => section.id !== "plugins")
      .map(section => {
        if (!trimmed || section.queryMatchMode === "source-ranked") return section;
        const rankedItems = section.items
          .map((item, index) => ({
            item,
            index,
            score: section.id === "threads" ? (match(item.label) || scoreCandidate(item, match)) : scoreCandidate(item, match),
            keywordScore: Math.max(0, ...item.searchKeywords?.map(match) ?? []),
          }))
          .filter(candidate => candidate.score > 0 || candidate.keywordScore > 0)
          .sort((left, right) => right.score - left.score || right.keywordScore - left.keywordScore || left.index - right.index)
          .map(candidate => candidate.item);
        return { ...section, items: rankedItems };
      });
    const add: ComposerSuggestionSection<T> = { id: "context-actions", title: leadingItems[0]?.group, items: actions };
    const pluginSection: ComposerSuggestionSection<T> = { ...sections.find(section => section.id === "plugins"), id: "plugins", items: plugins };
    const skillSection: ComposerSuggestionSection<T> = { id: "skills", items: skills };
    const home = !trimmed && !hasSource;
    let menu: ComposerSuggestionSection<T>[];
    if (home) {
      const primary = [...actions, ...plugins].filter(item => WORK_PRIMARY_KEYS.includes(item.key))
        .sort((left, right) => WORK_PRIMARY_KEYS.indexOf(left.key) - WORK_PRIMARY_KEYS.indexOf(right.key));
      menu = [{ ...add, id: "chatgpt-primary", items: primary },
        { ...pluginSection, items: plugins.filter(item => !primary.includes(item)).slice(0, 7) },
        { ...add, items: actions.filter(item => !primary.includes(item)) }, skillSection];
    } else if (trimmed) {
      menu = [add, pluginSection, skillSection].map(section => ({ ...section, items: section.id === "plugins"
        ? rankWorkPlugins(section.items, query, locale)
        : section.items.map(item => ({ item, score: Math.max(...[item.label, item.detail ?? "", ...item.searchTerms ?? [], ...item.searchKeywords ?? []].map(match)) }))
          .sort((left, right) => right.score - left.score).filter(item => item.score > 0).map(item => item.item) }));
    } else menu = [add, { ...pluginSection, items: plugins.slice(0, 7) }, skillSection];
    const nonempty = menu.filter(section => section.items.length).length;
    const exact: ComposerSuggestionCandidate<T>[] = [];
    const extractExact = (section: ComposerSuggestionSection<T>): ComposerSuggestionSection<T> => {
      if (!trimmed) return section;
      const items = section.items.filter(item => {
        if ([item.label, ...item.searchTerms ?? []].some(value => value.trim().toLowerCase() === trimmed.toLowerCase())) { exact.push(item); return false; }
        return true;
      });
      return { ...section, items };
    };
    const ordered = [...menu.map(extractExact).map(section => ({ ...section, showTitle: !home && section.showTitle,
      items: trimmed.length === 1 ? section.items.slice(0, nonempty === 1 ? 7 : section.id === "plugins" ? 3 : 2) : section.items })),
    ...context.map(extractExact).map(section => home ? { ...section, showTitle: false } : section)];
    const result = [...ordered.filter(section => section.id !== "skills"), ...ordered.filter(section => section.id === "skills")];
    return exact.length ? [{ id: "exact-matches", showTitle: false, items: exact }, ...result] : result;
  }
  const leading = !trimmed ? leadingItems : leadingItems.filter(item => scoreCandidate(item, match) > 0 || item.searchKeywords?.some(value => match(value) > 0));
  const groups = leading.length ? [{ id: "context-actions", title: leading[0]?.group, items: leading }, ...sections] : sections;
  if (!trimmed) return groups;
  const candidates = groups.flatMap(section => section.items.map(item => ({ item, section })));
  return [{ id: "search-results", showTitle: false, items: candidates.map(({ item, section }, index) => {
    const prefix = [item.label, ...item.searchTerms ?? []].some(value => value.toLowerCase().startsWith(trimmed.toLowerCase()));
    const priority = (section.id === "plugins" || section.id === "native-apps") && prefix ? section.id === "plugins" ? 0 : 1
      : ["chatgpt-conversations", "files", "sites", "threads"].includes(section.id) ? 3 : 2;
    const labelScore = match(item.label);
    const sourceRanked = section.queryMatchMode === "source-ranked";
    const score = (section.id === "threads" ? labelScore : 0) || (sourceRanked ? 1 : scoreCandidate(item, match));
    const keywordScore = sourceRanked ? 0 : Math.max(0, ...item.searchKeywords?.map(match) ?? []);
    return { item, index, priority, score, keywordScore, sourceRanked };
  }).filter(item => item.sourceRanked || item.score > 0 || item.keywordScore > 0)
    .sort((left, right) => left.priority - right.priority || right.score - left.score || right.keywordScore - left.keywordScore || left.index - right.index)
    .slice(0, 8).map(item => item.item) }];
}
