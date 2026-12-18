<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { Check, CircleHelp, KeyRound, LoaderCircle, Plus, RefreshCw, Trash2, Plug } from 'lucide-vue-next'
import { GENERATION_CHECK_TIMEOUT_MS } from '../../shared/model-config'
import { useModelSettings } from '../useModelSettings'
import ModelPicker from './ModelPicker.vue'

const emit = defineEmits<{ saved: []; dirtyChange: [dirty: boolean]; busyChange: [busy: boolean] }>()
const {
  config, selectedId, selectedProfile, activeProfile, readOnly, savedProfileCount, editor, editorDirty, originChanged,
  roles, rolesDirty, backup, backupProfiles, backupDirty, loading, busy, error, notice, probe, probing, probeError,
  generationCheck, checkingGeneration, generationError, testBlocker, canCheckGeneration, selectedConnectionStatus,
  refresh, selectProfile, saveProfile, activateProfile, deleteProfile, saveRoles, saveBackupSettings, probeModels, checkGeneration,
} = useModelSettings(() => emit('saved'))
const disabled = computed(() => loading.value || !!busy.value || checkingGeneration.value)
const models = computed(() => probe.value?.models ?? [])
const directoryProps = computed(() => ({
  options: models.value, disabled: disabled.value, showFetch: !models.value.length,
  fetching: probing.value, fetchDisabled: !editor.baseUrl.trim(),
}))
const probeStatus = computed(() => (probe.value?.message || probeError.value).match(/HTTP [0-9]{3}/)?.[0])
function successTime(value: string) { return new Date(value).toLocaleString() }
const testNote = computed(() => {
  if (testBlocker.value) return testBlocker.value
  if (generationError.value) return generationError.value
  const result = generationCheck.value
  if (!result) return '发送一次短请求，可能产生费用。'
  if (result.ok) return '连接成功，模型已响应。'
  const status = result.message.match(/HTTP (\d{3})/)?.[1]
  if (status === '401' || status === '403') return '访问被拒绝，请检查密钥和模型权限（HTTP ' + status + '）。'
  if (status === '429') return '请求受限，请检查额度或稍后再试（HTTP 429）。'
  if (status) return '测试失败（HTTP ' + status + '），请检查地址、协议和模型 ID。'
  if (result.message.includes('挑战')) return '服务有响应，但模型没有按要求返回测试内容。'
  return result.message.replace('生成验证', '连接测试')
})
function submitProfile(event: SubmitEvent) {
  const activate = !selectedProfile.value && event.submitter?.getAttribute('value') === 'activate'
  void saveProfile(activate)
}
async function fetchModels(show: () => void) {
  await probeModels()
  await nextTick()
  if (models.value.length) show()
}
const pendingSelection = ref<{ id: string | null } | null>(null), confirmDelete = ref(false)
function chooseProfile(id: string | null) {
  if (disabled.value || id === selectedId.value) return
  confirmDelete.value = false
  if (editorDirty.value) { pendingSelection.value = { id }; return }
  selectProfile(id)
}
function discardAndSwitch() {
  if (!pendingSelection.value) return
  selectProfile(pendingSelection.value.id); pendingSelection.value = null
}
async function remove() { if (await deleteProfile()) confirmDelete.value = false }
watch([editorDirty, rolesDirty, backupDirty], () => {
  if (!editorDirty.value) pendingSelection.value = null
  emit('dirtyChange', editorDirty.value || rolesDirty.value || backupDirty.value)
}, { immediate: true })
watch([busy, loading], () => emit('busyChange', !!busy.value || loading.value), { immediate: true })
onMounted(() => { void refresh() })
</script>

<template>
  <div class="model-settings">
    <div class="settings-page-heading">
      <h3>{{ config?.profiles.length ? 'API 连接' : '新建 API 连接' }}</h3>
      <span v-if="!config?.profiles.length && editorDirty" class="settings-dirty">未保存</span>
      <button v-if="config?.profiles.length" class="button secondary" :disabled="disabled || savedProfileCount >= 20 || selectedId === null" @click="chooseProfile(null)"><Plus :size="15" />新建连接</button>
    </div>

    <div v-if="loading && !config" class="settings-loading" role="status"><LoaderCircle :size="18" class="settings-spin" />正在读取已保存的连接…</div>
    <div v-else-if="!config" class="settings-load-error"><p class="inline-error" role="alert">{{ error || '暂时无法读取模型连接。' }}</p><button class="button secondary" @click="refresh"><RefreshCw :size="14" />重新读取</button></div>

    <template v-if="config">
      <div v-if="activeProfile" class="model-active-summary">
        <div><span class="model-summary-label">当前连接</span><strong>{{ activeProfile.name }}</strong><span v-if="activeProfile.name !== activeProfile.model" class="muted small">{{ activeProfile.model }}</span></div>
        <button class="text-button" :disabled="disabled" @click="activateProfile(null)">停用 API</button>
      </div>

      <div v-if="pendingSelection" class="settings-confirm" role="alert">
        <p>当前连接有未保存的修改。切换连接会放弃这些修改。</p>
        <div class="settings-button-row"><button class="button secondary" @click="pendingSelection = null">继续编辑</button><button class="button primary" @click="discardAndSwitch">放弃修改并切换</button></div>
      </div>

      <div class="model-workspace" :class="{ 'model-workspace-empty': !config.profiles.length }">
        <aside v-if="config.profiles.length" class="model-profile-list" aria-label="已保存的模型连接">
          <div class="model-list-heading"><span>所有连接</span><span>{{ savedProfileCount }}/20</span></div>
          <button v-for="profile in config.profiles" :key="profile.id" class="model-profile" :class="{ selected: selectedId === profile.id }" :aria-pressed="selectedId === profile.id" :disabled="disabled" @click="chooseProfile(profile.id)">
            <span class="model-profile-name">{{ profile.name }}<Check v-if="profile.id === config.activeProfileId" :size="14" aria-label="已启用" /></span>
            <span v-if="profile.name !== profile.model" class="model-profile-model">{{ profile.model || '未填写模型' }}</span>
            <span class="model-profile-meta"><span>{{ profile.source === 'environment' ? '环境配置 · 只读' : profile.apiKeyConfigured ? '密钥已保存' : '未保存密钥' }}</span><span v-if="profile.id === config.activeProfileId" class="model-in-use">使用中</span></span>
          </button>
          <button v-if="selectedId === null" class="model-profile selected model-profile-new" disabled><span class="model-profile-name"><Plus :size="14" />新建连接</span><span class="model-profile-model">填写右侧信息并保存</span></button>
        </aside>

        <form class="model-editor" @submit.prevent="submitProfile">
          <div v-if="config.profiles.length" class="model-editor-heading">
            <h4>{{ selectedProfile?.name || '新建连接' }}</h4>
            <span v-if="editorDirty" class="settings-dirty">未保存</span>
            <button v-if="selectedProfile && !readOnly" class="text-button danger" type="button" :disabled="disabled" @click="confirmDelete = !confirmDelete"><Trash2 :size="14" />删除连接</button>
          </div>
          <div v-if="confirmDelete" class="settings-confirm settings-confirm-danger" role="alert">
            <p>删除“{{ selectedProfile?.name }}”及其保存的密钥？{{ config.activeProfileId === selectedId ? '此连接正在使用，删除后 API 将停用。' : '' }}</p>
            <div class="settings-button-row"><button class="button secondary" type="button" :disabled="disabled" @click="confirmDelete = false">保留连接</button><button class="button danger-button" type="button" :disabled="disabled" @click="remove">{{ busy === 'delete' ? '删除中…' : '确认删除' }}</button></div>
          </div>
          <div v-if="readOnly" class="settings-info"><CircleHelp :size="16" /><span>环境配置只读。需要调整时，请新建并启用一个连接；环境配置不会自动覆盖你的选择。</span></div>
          <fieldset :disabled="disabled" class="settings-fieldset">
            <label>API 地址<input v-model="editor.baseUrl" :readonly="readOnly" type="url" placeholder="https://api.example.com/v1" maxlength="2048" required spellcheck="false" autocomplete="off" /></label>
            <label>API 协议<select v-model="editor.protocol" :disabled="disabled || readOnly"><option value="chat-completions">Chat Completions</option><option value="responses">Responses</option></select></label>
            <template v-if="!readOnly">
              <label><span class="settings-label-row"><span>API 密钥</span><span v-if="selectedProfile?.apiKeyConfigured" class="settings-key-state"><KeyRound :size="12" />已保存</span></span><input v-model="editor.apiKey" type="password" :placeholder="selectedProfile?.apiKeyConfigured ? '留空保留已保存的密钥' : '输入此服务的 API 密钥'" maxlength="8192" autocomplete="new-password" spellcheck="false" :disabled="editor.clearApiKey" /></label>
              <label v-if="selectedProfile?.apiKeyConfigured" class="settings-check"><input v-model="editor.clearApiKey" type="checkbox" @change="editor.apiKey = ''" /><span>清除已保存的密钥</span></label>
              <p v-if="originChanged && selectedProfile?.apiKeyConfigured" class="settings-warning">地址已更换主机。请重新输入密钥，或勾选清除旧密钥后保存。</p>
            </template>
            <div v-else class="model-key-summary"><KeyRound :size="14" />{{ selectedProfile?.apiKeyConfigured ? '密钥已由主机配置，不展示内容' : '主机未配置密钥' }}</div>
            <div class="model-picker">
              <ModelPicker id="model-id" v-model="editor.model" label="模型 ID" placeholder="输入模型 ID 或点右侧获取" :options="models" :readonly="readOnly" :disabled="disabled" show-fetch :fetching="probing" :fetch-disabled="!editor.baseUrl.trim()" @fetch="fetchModels" />
              <small v-if="probing" role="status">正在获取模型…</small>
              <small v-else-if="probeError || (probe && !models.length)" class="model-probe-warning" role="status">{{ probe?.ok ? '服务未返回模型' : '未能获取模型列表' }}{{ probeStatus ? '（' + probeStatus + '）' : '' }}，可手动填写模型 ID。</small>
              <small v-else-if="models.length" role="status">已获取 {{ models.length }} 个模型</small>
            </div>
            <label>连接名称{{ selectedProfile ? '' : '（可选）' }}<input v-model="editor.name" :readonly="readOnly" :placeholder="selectedProfile ? '例如：日常对话' : '留空使用模型 ID'" maxlength="80" :required="!!selectedProfile" autocomplete="off" /></label>
            <details class="model-advanced">
              <summary><strong>可选参数</strong><span>上下文长度、计费与只读低成本模型</span></summary>
              <label>上下文 token 上限<input v-model.number="editor.contextTokens" type="number" min="1024" max="2000000" step="1" :readonly="readOnly" /><small>仅影响这条连接的上下文预算；旧连接默认 100000。</small></label>
              <div class="settings-model-pricing settings-role-fields"><label>输入价格（美元 / 百万 tokens）<input v-model="editor.inputUsdPerMillionTokens" type="number" min="0" max="1000000" step="any" :readonly="readOnly" placeholder="未知" /><small>留空表示未知。</small></label><label>输出价格（美元 / 百万 tokens）<input v-model="editor.outputUsdPerMillionTokens" type="number" min="0" max="1000000" step="any" :readonly="readOnly" placeholder="未知" /><small>按此价格估算费用。</small></label></div>
              <div class="model-picker"><ModelPicker v-model="editor.lowCostModel" label="低成本模型 ID（可选）" placeholder="留空则不配置" v-bind="directoryProps" :readonly="readOnly" @fetch="fetchModels" /><small>沿用当前连接的服务和密钥。</small></div>
              <label v-if="editor.lowCostModel.trim()">低成本模型上下文上限（可选）<input v-model="editor.lowCostContextTokens" type="number" min="1024" max="2000000" step="1" :readonly="readOnly" placeholder="跟随当前连接" /><small>留空时沿用上方的上下文长度。</small></label>
              <div v-if="editor.lowCostModel.trim()" class="settings-model-pricing settings-role-fields"><label>低成本输入价格<input v-model="editor.lowCostInputUsdPerMillionTokens" type="number" min="0" max="1000000" step="any" :readonly="readOnly" placeholder="未知" /></label><label>低成本输出价格<input v-model="editor.lowCostOutputUsdPerMillionTokens" type="number" min="0" max="1000000" step="any" :readonly="readOnly" placeholder="未知" /></label></div>
              <label class="settings-check"><input v-model="editor.useLowCostModelForReadOnly" type="checkbox" :disabled="disabled || readOnly || !editor.lowCostModel.trim()" /><span>只读请求使用低成本模型</span></label>
            </details>
          </fieldset>

          <div class="model-editor-actions">
            <div class="model-test-row">
              <button class="button secondary" type="button" :disabled="!canCheckGeneration" @click="checkGeneration"><LoaderCircle v-if="checkingGeneration" :size="14" class="settings-spin" /><Plug v-else :size="14" />{{ checkingGeneration ? '测试中…' : '测试连接' }}</button>
              <span role="status" :class="{ 'model-probe-success': generationCheck?.ok, 'model-probe-warning': generationError || generationCheck?.ok === false }">{{ checkingGeneration ? `正在等待模型回复，最多 ${GENERATION_CHECK_TIMEOUT_MS / 1000} 秒。` : testNote }}</span>
            </div>
            <div class="settings-button-row">
              <template v-if="!selectedProfile">
                <button type="submit" class="button secondary" :disabled="disabled || !editorDirty">仅保存</button>
                <button type="submit" value="activate" class="button primary" :disabled="disabled || !!testBlocker">{{ busy === 'profile' ? '保存中…' : '保存并启用' }}</button>
              </template>
              <button v-else-if="editorDirty && !readOnly" class="button primary" type="submit" :disabled="disabled">{{ busy === 'profile' ? '保存中…' : '保存修改' }}</button>
              <button v-else-if="config.activeProfileId !== selectedProfile.id" class="button primary" type="button" :disabled="disabled || !selectedProfile.apiKeyConfigured" @click="activateProfile(selectedProfile.id)">{{ busy === 'activate' ? '启用中…' : '启用连接' }}</button>
            </div>
          </div>
          <div v-if="selectedConnectionStatus?.lastTestSuccessAt || selectedConnectionStatus?.lastConversationSuccessAt" class="model-success-history muted small" aria-label="模型生成记录">
            <p v-if="selectedConnectionStatus.lastTestSuccessAt">最近生成测试成功：<time :datetime="selectedConnectionStatus.lastTestSuccessAt">{{ successTime(selectedConnectionStatus.lastTestSuccessAt) }}</time></p>
            <p v-if="selectedConnectionStatus.lastConversationSuccessAt">最近日常对话成功：<time :datetime="selectedConnectionStatus.lastConversationSuccessAt">{{ successTime(selectedConnectionStatus.lastConversationSuccessAt) }}</time></p>
          </div>
        </form>
      </div>

      <p v-if="error" class="inline-error settings-feedback" role="alert">{{ error }}</p>
      <p v-if="notice" class="settings-success settings-feedback" role="status"><Check :size="15" />{{ notice }}</p>

      <form class="settings-role-card" @submit.prevent="saveRoles">
        <details class="settings-disclosure">
          <summary><span><strong>按用途选择模型</strong><small>记忆整理、能力生成和子分析</small></span><span class="settings-disclosure-state">{{ rolesDirty ? '未保存' : (roles.archivistModel || roles.toolsmithModel || roles.childAnalysisModel) ? '已自定义' : '按默认模型' }}</span></summary>
          <div class="settings-disclosure-content">
            <p class="muted small">留空沿用当前连接；任务中明确指定的模型优先。保存此设置不会开启自动执行。</p>
            <fieldset :disabled="disabled" class="settings-fieldset settings-role-fields">
              <ModelPicker v-model="roles.archivistModel" label="记忆整理模型" v-bind="directoryProps" @fetch="fetchModels" />
              <ModelPicker v-model="roles.toolsmithModel" label="能力生成模型" v-bind="directoryProps" @fetch="fetchModels" />
              <div>
                <ModelPicker v-model="roles.childAnalysisModel" label="子分析模型（可选）" :maxlength="128" v-bind="directoryProps" @fetch="fetchModels" />
                <small>用于启用协作分析时没有显式模型覆盖的子分析任务。</small>
              </div>
            </fieldset>
            <small v-if="!editor.baseUrl.trim()" class="muted">填写 API 地址后即可获取列表，也可直接输入模型 ID。</small>
            <small v-else-if="probeError || (probe && !models.length)" class="model-probe-warning" role="status">暂无可选模型，可手动输入 ID 或重新获取。</small>
        <div class="settings-role-footer"><span class="muted small">{{ rolesDirty ? '有未保存的模型修改' : `当前默认：${activeProfile?.model || '尚未启用 API 连接'}` }}</span><button class="button secondary" type="submit" :disabled="disabled || !rolesDirty">{{ busy === 'roles' ? '保存中…' : '保存模型选择' }}</button></div>
          </div>
        </details>
      </form>

      <form class="settings-role-card" @submit.prevent="saveBackupSettings">
        <details class="settings-disclosure">
          <summary><span><strong>备用连接</strong><small>授权后，安全只读请求会发送到此服务</small></span><span class="settings-disclosure-state">{{ backupDirty ? '未保存' : backup.backupProfileId ? (backup.allowReadOnlyBackup ? '已授权' : '未授权') : '未配置' }}</span></summary>
          <div class="settings-disclosure-content">
        <fieldset :disabled="disabled" class="settings-fieldset settings-role-fields">
          <label>备用 API 连接<select v-model="backup.backupProfileId"><option value="">不使用备用连接</option><option v-for="profile in backupProfiles" :key="profile.id" :value="profile.id">{{ profile.name }} · {{ profile.model }}</option></select><small>需要独立连接，不能与当前启用连接相同。</small></label>
          <label class="settings-check"><input v-model="backup.allowReadOnlyBackup" type="checkbox" :disabled="!backup.backupProfileId" /><span>授权安全只读请求切换到备用服务</span></label>
        </fieldset>
        <p class="muted small settings-backup-safety">只用于无工具、无流式输出且主服务尚未产生回复的只读请求；不会用于可写任务或重放已有输出。</p>
        <div class="settings-role-footer"><span class="muted small">{{ backupDirty ? '备用连接设置尚未保存' : backup.backupProfileId ? (backup.allowReadOnlyBackup ? '已授权安全只读请求使用备用连接' : '备用连接已选，尚未授权切换') : '未配置备用连接' }}</span><button class="button secondary" type="submit" :disabled="disabled || !backupDirty">{{ busy === 'backup' ? '保存中…' : '保存备用设置' }}</button></div>
          </div>
        </details>
      </form>
    </template>
  </div>
</template>
