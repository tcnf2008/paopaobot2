import test from "node:test";
import assert from "node:assert/strict";
import { WebFetchService } from "./WebFetchService.ts";
import type { RawWebPage, WebFetchProvider } from "./types.ts";

function createProvider(name: string, handler: (url: string) => RawWebPage): WebFetchProvider {
  return {
    name,
    async fetch(input) {
      return handler(input.url);
    }
  };
}

test("WebFetchService extracts article content from HTML", async () => {
  const service = new WebFetchService({
    httpProvider: createProvider("node_http_readability", (url) => ({
      url,
      finalUrl: url,
      titleHint: "Example Article",
      contentType: "text/html",
      statusCode: 200,
      bodyKind: "html",
      bodyText: `
        <html>
          <head><title>Example Article</title></head>
          <body>
            <article>
              <h1>Shipping the new runtime</h1>
              <p>The runtime now streams tool events and persists richer session metadata for debugging.</p>
              <p>This article explains the implementation details, migration notes, and rollout plan.</p>
            </article>
          </body>
        </html>
      `,
      provider: "node_http_readability"
    }))
  });

  const response = await service.fetch({
    url: "https://example.com/article",
    extraction_mode: "article"
  });

  assert.equal(response.data.title, "Example Article");
  assert.match(response.data.content_markdown, /Shipping the new runtime/);
  assert.equal(response.meta.fallback_used, false);
});

test("WebFetchService falls back to portal digest for link-heavy pages", async () => {
  const service = new WebFetchService({
    httpProvider: createProvider("node_http_readability", (url) => ({
      url,
      finalUrl: url,
      titleHint: "腾讯网",
      contentType: "text/html",
      statusCode: 200,
      bodyKind: "html",
      bodyText: `
        <html>
          <head>
            <title>腾讯网</title>
            <meta name="description" content="腾讯网从2003年创立至今，已经成为集新闻信息和生活服务为一体的门户平台。">
          </head>
          <body>
            <div id="hot-picks">
              <div class="card-title"><span class="title">热点精选</span></div>
              <a href="https://news.example.com/a1">中美就伊朗问题举行了高层会谈？外交部回应</a>
              <a href="https://news.example.com/a2">福建省政府领导成员分工调整</a>
              <a href="https://news.example.com/a3">商务部回应稀土出口管制</a>
              <a href="https://news.example.com/a4">“科幻电影般的战争”来了</a>
            </div>
            <div id="hot-video">
              <div class="card-title"><span class="title">今日热播</span></div>
              <a href="https://news.example.com/v1">国际航协：即便霍尔木兹海峡重新开放 全球航空燃油供应仍需数月才能恢复正常</a>
              <a href="https://news.example.com/v2">上万日本民众集会 抗议政府推进修宪扩军</a>
              <a href="https://news.example.com/v3">中国第42次南极考察 我国南极航空能力稳步增强</a>
            </div>
          </body>
        </html>
      `,
      provider: "node_http_readability"
    }))
  });

  const response = await service.fetch({
    url: "https://www.qq.com",
    extraction_mode: "article"
  });

  assert.equal(response.data.title, "腾讯网");
  assert.match(response.data.content_markdown, /## 热点精选/);
  assert.match(response.data.content_markdown, /## 今日热播/);
  assert.ok(response.data.section_titles.length >= 2);
});

test("WebFetchService preserves JSON responses as fenced markdown", async () => {
  const service = new WebFetchService({
    httpProvider: createProvider("node_http_readability", (url) => ({
      url,
      finalUrl: url,
      titleHint: null,
      contentType: "application/json",
      statusCode: 200,
      bodyKind: "json",
      bodyText: "{\"ok\":true,\"service\":\"test\"}",
      provider: "node_http_readability"
    }))
  });

  const response = await service.fetch({
    url: "https://example.com/data.json"
  });

  assert.match(response.data.content_markdown, /```json/);
  assert.equal(response.data.word_count, 1);
});

test("WebFetchService uses Playwright fallback for client-rendered shells", async () => {
  let playwrightCalls = 0;
  const service = new WebFetchService({
    httpProvider: createProvider("node_http_readability", (url) => ({
      url,
      finalUrl: url,
      titleHint: "App Shell",
      contentType: "text/html",
      statusCode: 200,
      bodyKind: "html",
      bodyText: `
        <html>
          <head><title>App Shell</title><script>window.__NEXT_DATA__ = {};</script></head>
          <body><div id="root">Loading...</div></body>
        </html>
      `,
      provider: "node_http_readability"
    })),
    playwrightProvider: createProvider("playwright_readability", (url) => {
      playwrightCalls += 1;
      return {
        url,
        finalUrl: `${url}/rendered`,
        titleHint: "Rendered Docs",
        contentType: "text/html",
        statusCode: 200,
        bodyKind: "html",
        bodyText: `
          <html>
            <head><title>Rendered Docs</title></head>
            <body>
              <article>
                <h1>Rendered from Playwright</h1>
                <p>This page required client-side rendering before the article content became available.</p>
                <p>The runtime should only pay this cost when the lightweight HTTP fetch clearly returned a shell.</p>
              </article>
            </body>
          </html>
        `,
        provider: "playwright_readability"
      };
    })
  });

  const response = await service.fetch({
    url: "https://example.com/app",
    extraction_mode: "article"
  });

  assert.equal(playwrightCalls, 1);
  assert.equal(response.meta.fallback_used, true);
  assert.equal(response.meta.fallback_reason, "client_rendered_shell");
  assert.equal(response.data.final_url, "https://example.com/app/rendered");
  assert.match(response.data.content_markdown, /Rendered from Playwright/);
});

test("WebFetchService tolerates canvas-heavy HTML and still extracts article content", async () => {
  const service = new WebFetchService({
    httpProvider: createProvider("node_http_readability", (url) => ({
      url,
      finalUrl: url,
      titleHint: "Canvas Article",
      contentType: "text/html",
      statusCode: 200,
      bodyKind: "html",
      bodyText: `
        <html>
          <head><title>Canvas Article</title></head>
          <body>
            <canvas id="hero-chart"></canvas>
            <article>
              <h1>Runtime WebFetch rollout</h1>
              <p>The runtime now handles WebFetch directly inside Node.js.</p>
              <p>This keeps startup simpler while preserving article extraction quality.</p>
            </article>
          </body>
        </html>
      `,
      provider: "node_http_readability"
    }))
  });

  const response = await service.fetch({
    url: "https://example.com/canvas-article",
    extraction_mode: "article"
  });

  assert.equal(response.data.title, "Canvas Article");
  assert.match(response.data.content_markdown, /Runtime WebFetch rollout/);
  assert.doesNotMatch(response.data.content_markdown, /hero-chart/);
});

test("WebFetchService falls back to Playwright when HTTP fetch hits a certificate error", async () => {
  let playwrightCalls = 0;
  const service = new WebFetchService({
    httpProvider: {
      name: "node_http_readability",
      async fetch() {
        const cause = Object.assign(
          new Error("Hostname/IP does not match certificate's altnames"),
          { code: "ERR_TLS_CERT_ALTNAME_INVALID" }
        );
        throw new Error("fetch failed", { cause });
      }
    },
    playwrightProvider: createProvider("playwright_readability", (url) => {
      playwrightCalls += 1;
      return {
        url,
        finalUrl: url,
        titleHint: "Rendered Despite Cert Error",
        contentType: "text/html",
        statusCode: 200,
        bodyKind: "html",
        bodyText: `
          <html>
            <head><title>Rendered Despite Cert Error</title></head>
            <body>
              <article>
                <h1>Playwright ignored the certificate error</h1>
                <p>The rendered browser fallback still returned readable content.</p>
              </article>
            </body>
          </html>
        `,
        provider: "playwright_readability"
      };
    })
  });

  const response = await service.fetch({
    url: "https://example.com/cert-error",
    extraction_mode: "article"
  });

  assert.equal(playwrightCalls, 1);
  assert.equal(response.meta.fallback_used, true);
  assert.equal(response.meta.fallback_reason, "https_certificate_error");
  assert.match(response.data.content_markdown, /Playwright ignored the certificate error/);
});

test("WebFetchService preserves API documentation parameter tables inside form elements", async () => {
  const service = new WebFetchService({
    httpProvider: createProvider("node_http_readability", (url) => ({
      url,
      finalUrl: url,
      titleHint: "API Documentation",
      contentType: "text/html",
      statusCode: 200,
      bodyKind: "html",
      bodyText: `
        <html>
          <head><title>API Documentation</title></head>
          <body>
            <main>
              <h1>用户详情查询接口</h1>
              <p>本文档介绍根据用户 ID 查询用户详细信息的 API 规范与契约。</p>
              <h2>请求参数</h2>
              <form class="auxo-form api-parameter-container">
                <div class="param-row">
                  <span class="param-name">user_id</span>
                  <span class="param-type">String</span>
                  <span class="param-required">必填</span>
                  <span class="param-desc">目标用户的唯一业务编号</span>
                </div>
                <div class="param-row">
                  <span class="param-name">include_details</span>
                  <span class="param-type">Boolean</span>
                  <span class="param-required">选填</span>
                  <span class="param-desc">是否返回用户扩展详细资料</span>
                </div>
              </form>
              <h2>响应参数</h2>
              <form class="auxo-form api-parameter-container">
                <div class="param-row">
                  <span class="param-name">nickname</span>
                  <span class="param-type">String</span>
                  <span class="param-desc">用户昵称</span>
                </div>
              </form>
            </main>
          </body>
        </html>
      `,
      provider: "node_http_readability"
    }))
  });

  const response = await service.fetch({
    url: "https://example.com/api-docs",
    extraction_mode: "technical_doc"
  });

  assert.equal(response.data.title, "API Documentation");
  assert.match(response.data.content_markdown, /用户详情查询接口/);
  assert.match(response.data.content_markdown, /user\\?_id/);
  assert.match(response.data.content_markdown, /目标用户的唯一业务编号/);
  assert.match(response.data.content_markdown, /nickname/);
});

test("PortalExtractor extracts >8 sections without sibling container bleed or article-link heading duplication", async () => {
  const sectionsHtml = Array.from({ length: 10 }, (_, idx) => {
    const n = idx + 1;
    return `
      <div class="channel-row">
        <div class="col-main">
          <div class="card-title"><span class="title">频道${n}</span><a href="https://news.example.com/more-${n}">更多</a></div>
          <a class="title" href="https://news.example.com/p${n}-1">频道${n}头条新闻一</a>
          <a class="title" href="https://news.example.com/p${n}-2">频道${n}头条新闻二</a>
          <a class="title" href="https://news.example.com/p${n}-3">频道${n}头条新闻三</a>
        </div>
      </div>
    `;
  }).join("\n");

  const service = new WebFetchService({
    httpProvider: createProvider("node_http_readability", (url) => ({
      url,
      finalUrl: url,
      titleHint: "大型门户",
      contentType: "text/html",
      statusCode: 200,
      bodyKind: "html",
      bodyText: `
        <html>
          <head><title>大型门户</title></head>
          <body>
            <div class="channel-row">
              <div class="col-empty">
                <div class="card-title"><span class="title">空壳频道</span><a href="https://news.example.com/empty-more">更多</a></div>
              </div>
              <div class="col-sibling">
                <div class="card-title"><span class="title">股市指数看板</span></div>
                <a href="https://gu.example.com/sh000001">上证指数 3639.59</a>
                <a href="https://gu.example.com/sz399001">深证成指 10768.18</a>
                <a href="https://gu.example.com/sz399006">创业板指 2335.84</a>
              </div>
            </div>
            ${sectionsHtml}
          </body>
        </html>
      `,
      provider: "node_http_readability"
    }))
  });

  const response = await service.fetch({
    url: "https://portal.example.com/",
    extraction_mode: "portal"
  });

  assert.ok(response.data.section_titles.includes("股市指数看板"));
  assert.ok(!response.data.section_titles.includes("空壳频道"), "Empty section must not steal sibling links");
  assert.ok(!response.data.section_titles.includes("频道1头条新闻一"), "Article link must not be treated as section heading");
  assert.ok(response.data.section_titles.includes("频道1"));
  assert.ok(response.data.section_titles.includes("频道10"));
  assert.equal(response.data.section_titles.length, 11);
});
