// Reads public pages with the static parser and with the browser and lists what only the browser saw. usage: node statichtml.mjs <out.json> [url...]
import { writeFileSync } from 'node:fs'; import { SourceReader } from '../../build/sourceReader.js'; import { loadConfig } from '../../build/config.js';
const [out, ...given] = process.argv.slice(2);
const urls = given.length ? given : `https://en.wikipedia.org/wiki/SQLite
https://en.wikipedia.org/wiki/List_of_countries_and_dependencies_by_population
https://en.wikipedia.org/wiki/2024_Summer_Olympics_medal_table
https://ko.wikipedia.org/wiki/대한민국
https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API
https://nodejs.org/en/about
https://react.dev/learn
https://vuejs.org/guide/introduction.html
https://docs.python.org/3/library/json.html
https://www.python.org/about/
https://docs.github.com/en/get-started/start-your-journey/hello-world
https://github.com/microsoft/playwright
https://github.com/microsoft/playwright/issues
https://github.com/microsoft/playwright/releases
https://arxiv.org/abs/2311.12983
https://arxiv.org/html/2505.20286
https://huggingface.co/bert-base-uncased
https://huggingface.co/datasets/rajpurkar/squad
https://huggingface.co/spaces/open-llm-leaderboard/open_llm_leaderboard
https://paperswithcode.com/sota/image-classification-on-imagenet
https://www.npmjs.com/package/react
https://pypi.org/project/requests/
https://crates.io/crates/serde
https://pkg.go.dev/net/http
https://stackoverflow.com/questions/11227809/why-is-processing-a-sorted-array-faster-than-processing-an-unsorted-array
https://news.ycombinator.com/
https://www.bbc.com/news
https://www.theguardian.com/international
https://www.nature.com/articles/s41586-021-03819-2
https://pubmed.ncbi.nlm.nih.gov/34265844/
https://www.usgs.gov/faqs/what-magnitude-earthquake
https://earthquake.usgs.gov/earthquakes/eventpage/us6000jllz/executive
https://www.worldometers.info/world-population/
https://ourworldindata.org/life-expectancy
https://data.worldbank.org/indicator/SP.POP.TOTL
https://www.basketball-reference.com/players/j/jordami01.html
https://www.imdb.com/title/tt0111161/
https://www.boxofficemojo.com/title/tt0111161/
https://coinmarketcap.com/
https://finance.yahoo.com/quote/AAPL/
https://www.weather.gov/
https://caniuse.com/fetch
https://orcid.org/0000-0002-1825-0097
https://openreview.net/forum?id=YicbFdNTTy
https://datatables.net/examples/data_sources/ajax.html
https://datatables.net/examples/basic_init/zero_configuration.html
https://quotes.toscrape.com/js/
https://www.kaggle.com/competitions/titanic
https://pubchem.ncbi.nlm.nih.gov/compound/2519
https://www.rcsb.org/structure/4HHB`.split('\n');
const words = t => new Set((t ?? '').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.,%-]*/gu)?.map(w => w.replace(/[.,-]+$/, '')) ?? []), num = w => /\d/.test(w);
const r = new SourceReader(loadConfig({ ...process.env, SURF_CLOUD_MODE: 'true' })), rows = [];
const read = async (url, on) => { process.env.SURF_EXTRACT_STATIC_HTML = String(on); const before = r.stats?.().pages_opened, t = performance.now(); const x = await r.read(url, 50000, 'full').catch(e => ({ error: String(e) })); return { ...x, ms: Math.round(performance.now() - t) }; };
await read('https://example.com/', false);
for (const url of urls) { const s = await read(url, true), b = await read(url, false), S = words(s.content), B = words(b.content), lost = [...B].filter(w => !S.has(w)), gained = [...S].filter(w => !B.has(w));
  rows.push({ url, s: { ms: s.ms, len: s.source_length, q: s.extraction_quality, e: s.error }, b: { ms: b.ms, len: b.source_length, q: b.extraction_quality, e: b.error }, words: B.size, lost: lost.length, lostNumbers: lost.filter(num).length, gained: gained.length, sample: lost.slice(0, 25), static: s.content, browser: b.content });
  console.log(url.slice(8, 78).padEnd(70), `static ${s.ms}ms ${s.source_length ?? '-'} ${s.error ?? s.extraction_quality}`.padEnd(42), `browser ${b.ms}ms ${b.source_length ?? '-'} ${b.error ?? b.extraction_quality}`.slice(0, 70).padEnd(44), `lost ${lost.length}/${B.size} num ${lost.filter(num).length} gained ${gained.length}`); }
writeFileSync(out, JSON.stringify(rows)); await r.dispose(); const ms = k => rows.map(x => x[k].ms).sort((a, b) => a - b)[rows.length >> 1]; console.log('median static', ms('s'), 'browser', ms('b')); process.exit(0);
