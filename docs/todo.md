新session，能自动设置相关名称，支持右键重命名。
能通过UI配置：LLM相关配置（增加上下文窗口大小、输出token上限、模型选择）、websearchKey配置。配置改成存储到："C:\Users\whp\.paopao\app-settings.json"

websearchtool 目前基于阿里云搜索api，后续这个接口不通了，或者相关key/url没有配置的话。降级成使用内部程序进行搜索，基于Puppeteer框架。

程序配置中 后续可配置项中：
删除：跨 Workspace Sidechain 、自动滚动策略、存储与记忆、模型能力
实现配置：默认侧边栏状态


需要在界面上显示当前会话的token使用情况，上下文窗口占用百分比 且 hover 显示 上下文用了多少token/总token上限


