<script setup lang="ts">
import { ref } from 'vue'
import {
  ArrowLeft, ArrowUpRight, BookOpen, ChevronDown, CircleCheck, FolderOpen, Library, ListTodo,
  MessageSquare, Monitor, Package, Search, Settings2, Sparkles, WifiOff,
} from 'lucide-vue-next'

withDefaults(defineProps<{
  online?: boolean; chatReady?: boolean; busy?: boolean; available?: boolean; workspaceName?: string
}>(), { online: true, available: true })
const emit = defineEmits<{
  back: []; general: []; tasks: []; library: []; artifacts: []; capabilities: []; settings: []; workspace: []; search: []
}>()
const types = ref<HTMLElement>()
const modules = ref<HTMLElement>()
const questions = ref<HTMLElement>()
function jumpTo(heading?: HTMLElement) {
  heading?.focus({ preventScroll: true })
  heading?.scrollIntoView({ block: 'start' })
}
const scopes = [
  { name: '直接回答', use: '问答、整理材料', scope: '普通对话直接发送。需要读取项目文件时，可以改选只读分析。' },
  { name: '撰写文稿', use: '周报、方案、说明', scope: '生成正文后自动保存到当前工作区的「成果」，可以继续编辑。' },
  { name: '分析', use: '读懂一个项目', scope: '只读项目分析可以列目录、读文件、搜索和查看差异，不会修改文件。' },
  { name: '定时任务', use: '提醒、定时分析', scope: '先预览时间、次数、目标对话和执行内容，再确认启用。普通提醒不调用模型；模型分析可能产生费用。' },
  { name: '分步执行', use: '需要分阶段完成的目标', scope: '进入任务中心核对目标、预算和授权，再开始执行。' },
  { name: '隔离编程', use: '修改项目、运行命令', scope: '先确认项目、改动范围并明确授权。改动在独立 Git 工作树中进行，完成后分别核对合入和验证结果。' },
]
</script>

<template>
  <article class="guide-page" aria-labelledby="guide-title">
    <div class="guide-content">
      <header class="guide-heading">
        <h1 id="guide-title"><BookOpen :size="22" aria-hidden="true" />使用指南</h1>
        <button type="button" class="button secondary" @click="emit('back')"><ArrowLeft :size="15" />返回对话</button>
      </header>
      <nav class="guide-links" aria-label="指南目录">
        <button type="button" @click="jumpTo(types)">发送与确认</button>
        <button type="button" @click="jumpTo(modules)">模块地图</button>
        <button type="button" @click="jumpTo(questions)">常见问题</button>
      </nav>

      <section class="quick-start" aria-labelledby="guide-start">
        <div class="guide-steps">
          <h2 id="guide-start">快速开始<small>写一份周报并保存</small></h2>
          <ol>
            <li>
              <h3>确认连接，打开通用对话</h3>
              <p>确认侧栏底部显示「主机在线」，在「模型与设备设置」连接模型或检查引擎状态。日常问答和写作可以使用通用对话。</p>
              <div class="step-actions" v-if="available">
                <button type="button" class="guide-link" @click="emit('settings')">去设置<ArrowUpRight :size="14" /></button>
                <button type="button" class="guide-link" :disabled="!online || busy" @click="emit('general')">打开通用对话<ArrowUpRight :size="14" /></button>
              </div>
            </li>
            <li>
              <h3>写清材料和想要的结果</h3>
              <p>直接输入目标和材料，系统会自动判断处理方式。可以试试这段话。</p>
              <blockquote>请写一份本周周报，分为进度、风险、下周计划。本周完成了登录页；接口联调延期一天；下周补齐测试。</blockquote>
            </li>
            <li>
              <h3>查看处理方式，发送任务</h3>
              <p>写周报时，输入区会显示「自动 · 撰写文稿」。判断不合适时可以改选处理方式。普通问答直接发送；计划和编程会先让你核对、确认。</p>
            </li>
            <li>
              <h3>在成果里找到周报</h3>
              <p>文稿任务完成后，正文自动收进当前工作区的「成果」，可以继续编辑或导出。排队和执行进度可在「任务中心」查看。</p>
            </li>
          </ol>
        </div>
        <aside class="guide-next" aria-label="当前工作台状态">
          <h3>现在可以做什么</h3>
          <div class="guide-status" role="status">
            <template v-if="!online"><WifiOff :size="16" />等待主机连接</template>
            <template v-else-if="!available"><Monitor :size="16" />正在读取引擎状态</template>
            <template v-else-if="!chatReady"><Settings2 :size="16" />还没有可用的对话引擎</template>
            <template v-else><CircleCheck :size="16" />有可选的对话引擎</template>
          </div>
          <p v-if="!online">可先阅读指南，重连后再开始任务。主机离线时显示的是上次读取的状态。</p>
          <p v-else-if="!available">稍后可查看可用的对话引擎。</p>
          <p v-else-if="!chatReady">在设置的「模型」中连接并启用模型，或在「引擎状态」检查本机工具。</p>
          <p v-else>点下方按钮打开通用对话。输入内容后，由你决定何时发送。</p>
          <div class="guide-actions" :class="{ 'setup-first': online && !chatReady }">
            <button type="button" class="button" :class="chatReady ? 'primary' : 'secondary'" :disabled="!online || busy || !available" @click="emit('general')"><MessageSquare :size="15" />开始普通对话</button>
            <button type="button" class="button" :class="chatReady ? 'secondary' : 'primary'" :disabled="!available" @click="emit('settings')"><Settings2 :size="15" />模型与设备设置</button>
          </div>
          <div class="guide-project">
            <h3>想处理项目文件？</h3>
            <p v-if="workspaceName">当前工作区是「{{ workspaceName }}」。在侧栏选好工作区，点「新对话」即可开始。</p>
            <p v-else>先在侧栏点「添加工作区」，选择「已有项目」，连接 Windows 主机上的项目目录。</p>
            <button class="guide-link" type="button" :disabled="!online || !available" @click="emit('workspace')">连接已有项目<ArrowUpRight :size="14" /></button>
          </div>
        </aside>
      </section>

      <section aria-labelledby="guide-types">
        <h2 id="guide-types" ref="types" tabindex="-1">发送与确认</h2>
        <p>先描述要做的事，再看输入区的处理方式和主按钮。系统自动判断，你也可以手动改选。发送前可查看、修改或移除已有的补充要求；需要更多控制时再展开设置。</p>
        <dl class="guide-scopes">
          <div v-for="item in scopes" :key="item.name">
            <dt>{{ item.name }}</dt><dd>{{ item.use }}</dd><dd>{{ item.scope }}</dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="guide-modules">
        <h2 id="guide-modules" ref="modules" tabindex="-1">模块地图</h2>
        <p>从左侧栏进入常用功能。手机上先点左上角的菜单按钮。</p>
        <div class="guide-modules">
          <section>
            <h3><Search :size="17" />对话与查找</h3>
            <p>「新对话」在当前工作区开始，「通用对话」适合日常问答。用「查找」或 Ctrl + K 搜索工作区、会话和成果。归档对话可从侧栏找回。</p>
            <button type="button" class="guide-link" @click="emit('search')">打开查找<ArrowUpRight :size="14" /></button>
          </section>
          <section>
            <h3><FolderOpen :size="17" />工作区与右侧工具</h3>
            <p>在对话右上角打开项目工具。「写作」里编辑文稿、查看成果，「资料」里浏览文件与记忆，「开发」里查看 Git 差异。</p>
            <button type="button" class="guide-link" @click="emit('back')">回到对话<ArrowUpRight :size="14" /></button>
          </section>
          <section>
            <h3><ListTodo :size="17" />任务中心</h3>
            <p>「工作概览」看待办，「会话任务」可停止或重试。多步目标在「工作流」管理。试着发送「每天早上九点提醒我喝水」，在「定时任务」核对并启用。</p>
            <button type="button" class="guide-link" :disabled="!available" @click="emit('tasks')">打开任务中心<ArrowUpRight :size="14" /></button>
          </section>
          <section>
            <h3><Library :size="17" />个人资料库</h3>
            <p>保存常用笔记、导入文件和成果。搜索并选中资料后点「引用到当前对话」，发送前可以移除引用。</p>
            <button type="button" class="guide-link" @click="emit('library')">打开个人资料库<ArrowUpRight :size="14" /></button>
          </section>
          <section>
            <h3><Package :size="17" />成果与记忆</h3>
            <p>写好的周报会自动进入「成果」。想保留普通回复时，点「保存为成果」。单独发一句「以后周报先写风险」，就能记下项目偏好。在「资料 → 记忆」可更正或忘记。</p>
            <button type="button" class="guide-link" @click="emit('artifacts')">查看成果<ArrowUpRight :size="14" /></button>
          </section>
          <section>
            <h3><Sparkles :size="17" />能力工坊</h3>
            <p>任务完成后说「把这次做法记下来」，到「任务中心 → 经验与 Skill」查看来源和草稿。选中工坊里的方法，在「复用与演进」查看实际采用、跳过和回退记录。</p>
            <button type="button" class="guide-link" @click="emit('capabilities')">进入能力工坊<ArrowUpRight :size="14" /></button>
          </section>
          <section>
            <h3><Settings2 :size="17" />工作台设置</h3>
            <p>在「模型」填写地址、协议和密钥，点模型 ID 右侧的「获取模型列表」选择模型，也可以手填 ID。获取列表只读取可用模型；「测试连接」单独发送一次短生成请求，可能产生费用。核对后点「保存并启用」，备用连接点「仅保存」。</p>
            <p>单独指定记忆整理模型时，展开「按用途选择模型」，点输入框右侧图标获取或展开列表。滚动选择，也可以输入关键词筛选，再点「保存模型选择」。留空会跟随当前连接。</p>
            <button type="button" class="guide-link" :disabled="!available" @click="emit('settings')">打开工作台设置<ArrowUpRight :size="14" /></button>
          </section>
        </div>
      </section>

      <section aria-labelledby="guide-questions">
        <h2 id="guide-questions" ref="questions" tabindex="-1">常见问题</h2>
        <details>
          <summary>怎样让多个助手分工？<ChevronDown :size="16" /></summary>
          <p>在「设置 → 执行」的「自动协作授权」选好允许参与的工具并保存。需要分工时，在输入框的「任务设置」勾选「启用自动协作」。主工具会判断是否需要分工并汇总结果，额外调用可能产生费用。</p>
        </details>
        <details>
          <summary>需要每次手动保存记忆吗？<ChevronDown :size="16" /></summary>
          <p>单独发一句「记住，周报先写风险」就可以。临时要求写在当次任务里。需要自动整理对话时，在「资料 → 记忆 → 记忆整理员 → 设置」开启空闲整理。它默认关闭，开启后可能产生模型费用。</p>
        </details>
        <details>
          <summary>为什么发送按钮是灰色的？<ChevronDown :size="16" /></summary>
          <p>先填写任务内容，确认主机在线、附件读取完毕。按输入区提示选择可用工具；尚未连接模型时，可保留原文并去设置连接模型。</p>
        </details>
        <details>
          <summary>任务中心空了，之前的结果去哪了？<ChevronDown :size="16" /></summary>
          <p>「会话任务」主要显示运行中、排队中和需要处理的会话。去侧栏「查找」打开原对话查看回复。已经保存的文稿可在对应工作区的「成果」找到。</p>
        </details>
        <details>
          <summary>手机显示主机离线，任务还在运行吗？<ChevronDown :size="16" /></summary>
          <p>Windows 主机关机时无法执行任务。若只是手机断网，主机上的任务可能仍在继续。恢复连接后到「任务中心」核对进度，再决定是否重试。</p>
        </details>
      </section>
    </div>
  </article>
</template>

<style scoped>
.guide-page {
  flex: 1; min-height: 0; overflow-y: auto; container-type: inline-size;
  color: var(--shell-ink); font-size: 14px; line-height: 1.7; overflow-wrap: anywhere;
}
.guide-content { max-width: 1056px; padding: 30px 36px 64px; margin: 0 auto; }
.guide-heading, h1, h3, .guide-links, .guide-link, .guide-status, summary { display: flex; align-items: center; gap: 8px; }
.guide-heading, summary { justify-content: space-between; }
h1 { font-size: 24px; letter-spacing: -.02em; }
h1 svg, h3 svg, .guide-link, .guide-links button { color: var(--shell-accent); }
h2 { font-size: 19px; line-height: 1.5; scroll-margin-top: 24px; }
h2:focus-visible { outline: 2px solid var(--shell-accent); outline-offset: 4px; }
h2 small { margin-left: 12px; font-size: 14px; color: #646574; font-weight: 400; }
h3 { font-size: 15px; font-weight: 600; }
p, dd { color: #565966; margin: 4px 0 0; }
.guide-links { flex-wrap: wrap; margin: 4px 0 16px; gap: 0 22px; }
.guide-links button, .guide-link { font-size: 13px; padding: 0; min-height: 36px; font-weight: 500; }
.guide-link { display: inline-flex; gap: 3px; }
.step-actions { display: none; }
.guide-links button:hover, .guide-link:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 4px; }
.guide-content > section + section { margin-top: 32px; }
.quick-start { display: grid; grid-template-columns: minmax(0, 1fr) minmax(252px, 31%); gap: 32px; }
ol { margin: 18px 0 0; padding: 0; list-style: none; counter-reset: step; }
li { position: relative; padding-left: 38px; counter-increment: step; }
li + li { margin-top: 18px; }
li::before {
  content: counter(step); position: absolute; left: 0; top: 0; border-radius: 50%; width: 26px; height: 26px;
  display: grid; place-items: center; font-size: 13px; color: #4843bd; background: var(--shell-accent-soft); font-weight: 600;
}
li:not(:last-child)::after { content: ''; position: absolute; top: 32px; bottom: -12px; left: 12px; border-left: 1px solid #e6e5f4; }
blockquote { margin: 10px 0 0; padding: 10px 14px; background: #f7f7fc; border-left: 3px solid #a5a1e8; border-radius: 0 8px 8px 0; user-select: all; }
.guide-next { align-self: start; padding: 20px; border-radius: 14px; border: 1px solid #e4e2f7; background: linear-gradient(155deg, #f3f2ff, #fcfcff 78%); }
.guide-next p { font-size: 13px; }
.guide-status { margin-top: 16px; color: #4945a6; font-weight: 600; font-size: 13px; }
.guide-actions { display: grid; gap: 8px; margin: 16px 0 20px; }
.guide-actions .button { min-height: 39px; }
.guide-actions .primary { background: var(--shell-accent); border-color: var(--shell-accent); }
.guide-actions .primary:hover:not(:disabled) { background: #4846bb; }
.guide-actions.setup-first button:last-child { order: -1; }
.guide-project { padding-top: 16px; border-top: 1px solid #e4e2f7; }
.guide-scopes { margin: 14px 0 0; border: 1px solid var(--shell-line); border-radius: 12px; }
.guide-scopes > div { display: grid; align-items: baseline; grid-template-columns: 82px 185px 1fr; gap: 12px; padding: 13px 18px; }
.guide-scopes > div + div, details + details { border-top: 1px solid var(--shell-line); }
dt { color: #4945a6; font-weight: 600; }
dd { margin: 0; }
dd:first-of-type { color: var(--shell-ink); }
.guide-modules { margin-top: 14px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.guide-modules section { border: 1px solid var(--shell-line); border-radius: 12px; padding: 17px 20px 10px; display: flex; align-items: start; flex-direction: column; }
.guide-modules section:last-child { grid-column: 1 / -1; }
.guide-modules p { margin: 6px 0 4px; }
.guide-modules button { margin-top: auto; }
details { padding: 4px 0; }
summary { min-height: 44px; font-weight: 550; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
details[open] summary svg { transform: rotate(180deg); }
details p { margin: 0 0 12px; }
@container (max-width: 820px) {
  .guide-content { padding: 22px 24px 48px; }
  .quick-start, .guide-modules { grid-template-columns: minmax(0, 1fr); gap: 16px; }
  .step-actions { display: flex; flex-wrap: wrap; gap: 0 18px; }
  .guide-scopes > div { grid-template-columns: 72px 1fr; gap: 4px 10px; }
  .guide-scopes dd:last-child { grid-column: 1 / -1; }
}
@container (max-width: 500px) {
  .guide-content { padding: 15px 16px 36px; }
  h1 { font-size: 20px; }
  h2 { font-size: 17px; }
  h2 small { display: block; margin: 2px 0 0; }
  .guide-links { gap: 0 17px; margin-bottom: 12px; }
  .guide-links button, .guide-link { min-height: 42px; }
  li { padding-left: 34px; }
  .guide-heading button { padding: 8px 10px; }
  .guide-modules section, .guide-next, .guide-scopes > div { padding: 14px; }
  .guide-content > section + section { margin-top: 24px; }
}
</style>
