import unittest

from python_sidecar.app.capabilities.web_fetch import WebFetchCapability


class WebFetchCapabilityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.capability = WebFetchCapability()

    def test_article_extraction_keeps_article_content(self) -> None:
        html = """
        <html>
          <head>
            <title>Example Article</title>
          </head>
          <body>
            <article>
              <h1>Shipping the new runtime</h1>
              <p>The runtime now streams tool events and persists richer session metadata for debugging.</p>
              <p>This article explains the implementation details, migration notes, and rollout plan.</p>
            </article>
          </body>
        </html>
        """

        result = self.capability._extract_html_result(
            requested_url="https://example.com/article",
            final_url="https://example.com/article",
            status_code=200,
            content_type="text/html",
            html=html,
            max_chars=None,
            extraction_mode="article",
        )

        self.assertEqual(result["title"], "Example Article")
        self.assertIn("Shipping the new runtime", result["content_markdown"])
        self.assertNotIn("## 热点精选", result["content_markdown"])

    def test_link_heavy_portal_page_falls_back_to_structured_digest(self) -> None:
        html = """
        <html>
          <head>
            <title>腾讯网</title>
            <meta
              name="description"
              content="腾讯网从2003年创立至今，已经成为集新闻信息和生活服务为一体的门户平台。"
            />
          </head>
          <body>
            <div class="site-header">
              <a href="/login">登录</a>
              <a href="/register">注册</a>
            </div>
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
        """

        result = self.capability._extract_html_result(
            requested_url="https://www.qq.com",
            final_url="https://www.qq.com",
            status_code=200,
            content_type="text/html",
            html=html,
            max_chars=None,
            extraction_mode="article",
        )

        self.assertEqual(result["title"], "腾讯网")
        self.assertIn("## 热点精选", result["content_markdown"])
        self.assertIn("## 今日热播", result["content_markdown"])
        self.assertIn("商务部回应稀土出口管制", result["content_markdown"])
        self.assertIn("国际航协：即便霍尔木兹海峡重新开放", result["content_markdown"])
        self.assertGreaterEqual(len(result["section_titles"]), 2)


if __name__ == "__main__":
    unittest.main()
