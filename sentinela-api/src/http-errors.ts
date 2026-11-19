/**
 * Mensagem que pode ser mostrada ao usuário. O filtro de erros só repassa mensagens marcadas assim;
 * as demais respostas de erro usam textos genéricos, sem detalhes internos.
 */
export const exposed = (message: string) => ({ message, expose: true });
