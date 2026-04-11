import asyncio
from app.capabilities.web_fetch import WebFetchCapability, WebFetchRequest

async def test_fetch():
    cap = WebFetchCapability()
    # Try fetching a real URL
    request = WebFetchRequest(url="https://www.google.com", extraction_mode="article")
    try:
        result = await cap.handle(request)
        print("Fetch successful!")
        print(f"Title: {result.get('title')}")
        print(f"Content length: {len(result.get('content_markdown', ''))}")
    except Exception as e:
        print(f"Fetch failed: {e}")

if __name__ == "__main__":
    asyncio.run(test_fetch())
