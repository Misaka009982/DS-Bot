const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

// 模型与档位作为一项配置校验，避免换模型时沿用另一个模型的档位。
export async function resolveMemoryModel(rt, value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'model' && key !== 'effort')
    || typeof value.model !== 'string' || value.model.trim() === '' || value.model.length > 1024) {
    throw invalid('请选择记忆模型。')
  }
  if (value.effort !== undefined && value.effort !== null && (typeof value.effort !== 'string' || value.effort.length > 64)) {
    throw invalid('请选择记忆模型支持的思考档位。')
  }
  const wanted = value.model.trim()
  if (rt.isLocalAgentRef?.(wanted) === true) throw invalid('独立记忆模型请选择模型 API。')
  const model = await rt.resolveModel(wanted)
  if (rt.isLocalAgentRef?.(model) === true) throw invalid('独立记忆模型请选择模型 API。')
  const effort = await rt.resolveEffort(model, value.effort)
  return { model, ...(effort === undefined ? {} : { effort }) }
}
