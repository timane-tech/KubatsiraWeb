/*
 * Acesso aos dados (equivalente aos DAOs da app Android). Só este ficheiro escreve SQL.
 * As consultas e as colunas são as da base partilhada do Kubatsira.
 */
const Dados = (() => {

  // ---------- Autenticação ----------
  const SELECT_USER =
    "SELECT u.id, u.telefone, COALESCE(NULLIF(u.nome_exibicao, ''), c.nome, '') AS nome, u.tipo_usuario, " +
    "u.ativo, c.id AS cliente_id, u.permissoes, u.ultimo_acesso " +
    "FROM usuarios u LEFT JOIN clientes c ON c.usuario_id = u.id ";

  function lerUser(r) {
    return {
      id: Number(r.id),
      utilizador: r.telefone,
      nome: r.nome,
      perfil: r.tipo_usuario,
      ativo: r.ativo === "true" || r.ativo === "t" || r.ativo === true,
      clienteId: r.cliente_id ? Number(r.cliente_id) : 0,
      permissoes: traduzPermissoes(r.permissoes),
      ultimoAcesso: r.ultimo_acesso,
    };
  }

  // Códigos do Kubatsira -> códigos da app
  function traduzPermissoes(gravadas) {
    if (!gravadas || !gravadas.trim()) return gravadas || "";
    const s = new Set();
    for (let c of gravadas.split(",")) {
      let x = c.trim();
      if (x === "PRESTACOES_DIA" || x === "COBRANCAS_HOJE") x = "COBRANCAS";
      else if (x === "AGENTES") x = "UTILIZADORES";
      if (x) s.add(x);
    }
    return [...s].join(",");
  }

  async function autenticar(utilizador, senha) {
    if (!utilizador || !senha) return null;
    const h = await Regras.hash(senha);
    const rows = await DB.consultar(
      SELECT_USER + "WHERE LOWER(u.telefone) = LOWER(?) AND u.senha_hash = ?",
      [utilizador.trim(), h]
    );
    if (!rows.length) return null;
    const u = lerUser(rows[0]);
    if (u.ativo) {
      const agora = Regras.agoraLocal();
      await DB.executar("UPDATE usuarios SET ultimo_acesso = ? WHERE id = ?", [agora, u.id]);
    }
    return u;
  }

  // ---------- Controlo de Acesso (RegistoAcessoDao): entradas, saídas, falhas e bloqueios ----------
  async function registarAcesso(evento, utilizador, usuarioId, perfil, detalhe) {
    try {
      await DB.executar("INSERT INTO registo_acessos (data_hora, utilizador, usuario_id, perfil, evento, dispositivo, aparelho, detalhe) " +
        "VALUES (?::timestamp, ?, ?::int, ?, ?, 'TELEMOVEL', ?, ?)",
        [Regras.agoraLocal(), String(utilizador || "(vazio)").trim().slice(0, 100) || "(vazio)", usuarioId || null, perfil || null, evento,
          ("Web · " + (navigator.userAgent.match(/iPhone|iPad|Android|Windows|Mac OS X|Linux/) || ["navegador"])[0]).slice(0, 100),
          String(detalhe || "").slice(0, 300)]);
    } catch (e) { /* o registo nunca impede a entrada */ }
  }
  // Bloqueio por senhas erradas: aviso de segurança no sino da administração (NotificacaoDao.avisarEntradaBloqueada)
  async function avisarEntradaBloqueada(utilizador, tentativas, segundos) {
    try {
      if (!(await sinoAtivo())) return;
      const agora = Regras.agoraLocal();
      await DB.executar("INSERT INTO notificacoes (tipo, titulo, mensagem, de_nome, para_perfil, chave, criada_em) VALUES (?, ?, ?, ?, 'ADMIN', ?, ?::timestamp) ON CONFLICT DO NOTHING",
        ["SEGURANCA", "Entrada bloqueada por senhas erradas",
          tentativas + " tentativas falhadas seguidas" + (utilizador ? ` com o utilizador "${utilizador}"` : "") + ". A entrada ficou bloqueada " + segundos +
          " segundos (" + agora.substring(0, 16) + "). Se não foi um utilizador legítimo, considere mudar as senhas.", "Kubatsira", "bloqueio:" + agora, agora]);
    } catch (e) {}
  }

  // Bens de garantia do pedido mais recente do cliente (para preencher o novo pedido)
  async function ultimaGarantia(clienteId) {
    try {
      const r = await DB.consultar("SELECT bens_garantia FROM emprestimos WHERE cliente_id = ? AND COALESCE(TRIM(bens_garantia),'') <> '' " +
        "ORDER BY data_solicitacao DESC, id DESC LIMIT 1", [clienteId]);
      return r.length ? String(r[0].bens_garantia).trim() : "";
    } catch (e) { return ""; }
  }

  // A senha está certa? (Desbloqueio: mostrar valores, exportar PDF) — não altera nada na base
  async function senhaCorreta(id, senha) {
    if (!senha) return false;
    const h = await Regras.hash(senha);
    return (await DB.consultar("SELECT 1 FROM usuarios WHERE id = ? AND senha_hash = ?", [id, h])).length > 0;
  }

  // ---------- SMS enviados à mão (iPhone): ficam na mesma tabela do envio automático ----------
  // Turno = hora do horário (8, 12, 14), como na app; a regra UNIQUE (dia, turno, cliente) evita repetir.
  async function smsJaEnviados(diaISO, turno) {
    try {
      return new Set((await DB.consultar("SELECT cliente_id FROM sms_cobranca WHERE dia = ?::date AND turno = ?::smallint", [diaISO, turno]))
        .map((r) => Number(r.cliente_id)));
    } catch (e) { return new Set(); }
  }
  // Quem NÃO recebe os SMS de alerta (clientes.sms_alerta = FALSE). Vale em todos os sistemas (PC, web, telemóvel, Internet).
  // Base antiga sem a coluna: ninguém está excluído.
  async function smsSemAlerta() {
    try { return new Set((await DB.consultar("SELECT id FROM clientes WHERE sms_alerta = FALSE")).map((r) => Number(r.id))); }
    catch (e) { return new Set(); }
  }
  // Todos os clientes com a indicação se recebem alertas: [{ id, nome, telefone, alerta }]
  async function smsClientesAlerta() {
    await DB.executar("ALTER TABLE clientes ADD COLUMN IF NOT EXISTS sms_alerta BOOLEAN NOT NULL DEFAULT TRUE");
    return (await DB.consultar("SELECT c.id, c.nome, COALESCE(u.telefone, '') AS telefone, COALESCE(c.sms_alerta, TRUE) AS alerta " +
      "FROM clientes c LEFT JOIN usuarios u ON u.id = c.usuario_id ORDER BY c.nome"))
      .map((r) => ({ id: Number(r.id), nome: r.nome || "", telefone: r.telefone || "", alerta: r.alerta === true || r.alerta === "t" || r.alerta === "true" }));
  }
  // mudancas = [{ id, alerta }]
  async function smsDefinirAlertas(mudancas) {
    if (!mudancas.length) return 0;
    await DB.lote(mudancas.map((m) => ({ sql: "UPDATE clientes SET sms_alerta = ?::boolean WHERE id = ?::int", params: [!!m.alerta, m.id] })));
    DB.limparCache();
    return mudancas.length;
  }
  async function registarSmsManual(diaISO, turno, clienteId, nome, telefone, valor, texto, quem) {
    try {
      await DB.executar("INSERT INTO sms_cobranca (dia, turno, cliente_id, nome, telefone, valor, texto, enviado_em, enviado_por, automatico) " +
        "VALUES (?::date, ?::smallint, ?::int, ?, ?, ?::numeric, ?, ?::timestamp, ?, FALSE) ON CONFLICT (dia, turno, cliente_id) DO NOTHING",
        [diaISO, turno, clienteId, nome, telefone, Regras.arredondar(valor), texto, Regras.agoraLocal(), quem]);
    } catch (e) { /* tabela antiga: não impede o envio */ }
  }

  // A conta ligada ao Face ID / impressão digital deste aparelho (a identidade já foi confirmada pelo aparelho)
  // Assinatura da sessão guardada no aparelho (para não voltar ao login ao atualizar a página).
  // Depende da senha: se a senha mudar, a sessão guardada deixa de valer. (senha_hash nunca vai para a cache)
  async function assinaturaSessao(id) {
    const r = await DB.consultar("SELECT senha_hash FROM usuarios WHERE id = ?", [id]);
    return r.length && r[0].senha_hash ? Regras.hash(id + "|" + r[0].senha_hash + "|sessao-web") : "";
  }

  async function obterUtilizador(id) {
    const rows = await DB.consultar(SELECT_USER + "WHERE u.id = ?", [id]);
    return rows.length ? lerUser(rows[0]) : null;
  }

  async function idAdminPrincipal() {
    const r = await DB.consultar("SELECT COALESCE(MIN(id),0) AS id FROM usuarios WHERE tipo_usuario='ADMIN' AND ativo", []);
    return r.length ? Number(r[0].id) : 0;
  }

  // ---------- Prestações ----------
  const SELECT_PREST =
    "SELECT p.id, p.emprestimo_id, p.numero_prestacao, p.data_vencimento, p.valor_esperado, p.valor_pago, " +
    "p.multa_congelada, p.status, p.data_pagamento, c.id AS cliente_id, c.nome, c.classificacao, u.telefone, c.local_negocio, p.multa_alterada_por, " +
    "COALESCE(p.multa_dias_parados, 0) AS multa_dias_parados, p.multa_parada_em, p.multa_parada_por " +
    "FROM prestacoes p JOIN emprestimos e ON e.id = p.emprestimo_id " +
    "JOIN clientes c ON c.id = e.cliente_id JOIN usuarios u ON u.id = c.usuario_id ";

  // Prestação por pagar que já está, na verdade, coberta (multa removida) — não conta como cobrança.
  const JA_COBERTA =
    "(p.multa_congelada IS NOT NULL AND COALESCE(p.valor_pago,0)+0.005 >= p.valor_esperado + p.multa_congelada)";

  function lerPrest(r) {
    return {
      id: Number(r.id),
      emprestimoId: Number(r.emprestimo_id),
      numero: Number(r.numero_prestacao),
      vencimento: Regras.dataBase(r.data_vencimento),
      valor: Number(r.valor_esperado),
      valorPago: Number(r.valor_pago || 0),
      multaCongelada: r.multa_congelada == null ? null : Number(r.multa_congelada),
      estado: r.status,
      dataPagamento: Regras.dataBase(r.data_pagamento),
      clienteId: Number(r.cliente_id),
      nomeCliente: r.nome,
      classificacao: r.classificacao,
      telefoneCliente: r.telefone,
      localNegocio: r.local_negocio,
      multaAlteradaPor: r.multa_alterada_por,
      diasParados: Number(r.multa_dias_parados || 0),
      multaParadaEm: r.multa_parada_em || null,
      multaParadaPor: r.multa_parada_por || null,
    };
  }

  // Colunas da multa parada por acordo (as mesmas do PC e do Android). Criadas uma vez por sessão,
  // antes da primeira leitura de prestações.
  let colunasMultaProm = null;
  function garantirColunasMulta() {
    if (!colunasMultaProm) colunasMultaProm = (async () => {
      try {
        await DB.executar("ALTER TABLE prestacoes ADD COLUMN IF NOT EXISTS multa_dias_parados NUMERIC NOT NULL DEFAULT 0");
        await DB.executar("ALTER TABLE prestacoes ADD COLUMN IF NOT EXISTS multa_parada_em TIMESTAMP NULL");
        await DB.executar("ALTER TABLE prestacoes ADD COLUMN IF NOT EXISTS multa_parada_por VARCHAR(100) NULL");
      } catch (e) { colunasMultaProm = null; }
    })();
    return colunasMultaProm;
  }
  async function consultarPrest(sql, params) {
    await garantirColunasMulta();
    return DB.consultar(sql, params || []);
  }

  const listarPorPagar = async () =>
    (await consultarPrest(SELECT_PREST +
      "WHERE p.status='PENDENTE' AND e.status='APROVADO' AND NOT " + JA_COBERTA +
      " ORDER BY p.data_vencimento, c.nome", [])).map(lerPrest);

  const listarCobrancas = async (ateISO) =>
    (await consultarPrest(SELECT_PREST +
      "WHERE p.status='PENDENTE' AND e.status='APROVADO' AND p.data_vencimento <= ? AND NOT " + JA_COBERTA +
      " ORDER BY p.data_vencimento, c.nome", [ateISO])).map(lerPrest);

  // Prestações pagas com a data de pagamento entre "de" e "ate" (filtro "Pagas" das Prestações do Dia)
  const listarPagas = async (deISO, ateISO) =>
    (await consultarPrest(SELECT_PREST +
      "WHERE p.status='PAGO' AND p.data_pagamento::date BETWEEN ?::date AND ?::date" +
      " ORDER BY p.data_pagamento DESC, c.nome", [deISO || "1900-01-01", ateISO || "2999-12-31"])).map(lerPrest);

  const listarPorEmprestimo = async (empId) =>
    (await consultarPrest(SELECT_PREST + "WHERE p.emprestimo_id = ? ORDER BY p.numero_prestacao", [empId])).map(lerPrest);

  // ---------- Dados de UM cliente (painel do cliente) ----------
  const porPagarDoCliente = async (clienteId) =>
    (await consultarPrest(SELECT_PREST +
      "WHERE p.status='PENDENTE' AND e.status='APROVADO' AND c.id=? ORDER BY p.data_vencimento", [clienteId])).map(lerPrest);

  async function emprestimosDoCliente(clienteId) {
    const lista = (await DB.consultar(SELECT_EMP + "WHERE e.cliente_id=? ORDER BY e.id DESC", [clienteId])).map(lerEmp);
    if (!lista.length) return lista;
    const ids = lista.map((e) => e.id);
    const porId = new Map(lista.map((e) => [e.id, e]));
    const hoje = Regras.hojeISO();
    const prest = (await consultarPrest(SELECT_PREST +
      "WHERE p.emprestimo_id = ANY(?::int[]) ORDER BY p.emprestimo_id, p.numero_prestacao", ["{" + ids.join(",") + "}"])).map(lerPrest);
    for (const p of prest) {
      const e = porId.get(p.emprestimoId); if (!e) continue;
      e.totalPrestacoes++;
      if (p.estado === "PAGO") { e.prestacoesPagas++; e.jaPago += p.valorPago; }
      else { e.emFalta += Regras.emFalta(p, hoje); if (Regras.diasAtraso(p.vencimento, hoje) > 0) e.prestacoesEmAtraso++; }
    }
    for (const e of lista) { e.emFalta = Regras.arredondar(e.emFalta); e.jaPago = Regras.arredondar(e.jaPago); }
    return lista;
  }

  // ---------- Balanço (Administrador) ----------
  async function balanco() {
    // as três consultas ao mesmo tempo (antes eram seguidas)
    const pPagas = DB.consultar("SELECT COUNT(*) AS n FROM prestacoes WHERE status='PAGO'", []);
    const pPorPagar = listarPorPagar();
    pPagas.catch(() => {}); pPorPagar.catch(() => {});
    const r = (await DB.consultar(
      "SELECT " +
      "COALESCE(SUM(CASE WHEN status IN ('APROVADO','PAGO') THEN valor_solicitado END),0) AS capital," +
      "COALESCE(SUM(CASE WHEN status IN ('APROVADO','PAGO') THEN valor_total - valor_solicitado END),0) AS margem," +
      "COUNT(CASE WHEN status='PENDENTE' THEN 1 END) AS pendentes," +
      "COUNT(CASE WHEN status='APROVADO' THEN 1 END) AS emcurso," +
      "COUNT(CASE WHEN status='PAGO' THEN 1 END) AS pagos," +
      "COUNT(CASE WHEN status='REJEITADO' THEN 1 END) AS rejeitados," +
      "COUNT(CASE WHEN status='CANCELADO' THEN 1 END) AS cancelados " +
      "FROM emprestimos", []))[0];

    const ind = {
      capitalInvestido: Number(r.capital),
      margemLucro: Number(r.margem),
      pendentes: Number(r.pendentes), emCurso: Number(r.emcurso), pagos: Number(r.pagos),
      rejeitados: Number(r.rejeitados), cancelados: Number(r.cancelados),
      totalAReceber: 0, emAtraso: 0, prestacoesPagas: 0, prestacoesNoPrazo: 0, prestacoesAtrasadas: 0,
    };
    ind.prestacoesPagas = Number((await pPagas)[0].n);
    const hoje = Regras.hojeISO();
    for (const p of await pPorPagar) {
      ind.totalAReceber += Regras.emFalta(p, hoje);
      if (Regras.diasAtraso(p.vencimento, hoje) > 0) { ind.prestacoesAtrasadas++; ind.emAtraso += Regras.emFalta(p, hoje); }
      else ind.prestacoesNoPrazo++;
    }
    ind.totalAReceber = Regras.arredondar(ind.totalAReceber);
    ind.emAtraso = Regras.arredondar(ind.emAtraso);
    return ind;
  }

  // Cobranças previstas: em atraso + o que vence em cada um dos próximos 7 dias
  async function cobrancasPrevistas() {
    const hoje = Regras.hojeISO();
    const mapa = new Map();
    mapa.set("Atraso", 0);
    for (let i = 0; i < 7; i++) {
      const d = new Date(hoje + "T00:00:00"); d.setDate(d.getDate() + i);
      const iso = Regras.isoLocal(d);
      const rot = i === 0 ? "Hoje" : Regras.data(iso).substring(0, 5);
      mapa.set(rot, 0);
    }
    const ate = new Date(hoje + "T00:00:00"); ate.setDate(ate.getDate() + 6);
    for (const p of await listarCobrancas(Regras.isoLocal(ate))) {
      let chave;
      if (Regras.diasAtraso(p.vencimento, hoje) > 0) chave = "Atraso";
      else if (p.vencimento === hoje) chave = "Hoje";
      else chave = Regras.data(p.vencimento).substring(0, 5);
      if (!mapa.has(chave)) mapa.set(chave, 0);
      mapa.set(chave, mapa.get(chave) + Regras.emFalta(p, hoje));
    }
    return mapa;
  }

  // Entradas vs Saídas dos últimos 6 meses (entradas, empréstimos/desembolso, despesas)
  async function graficoEntradasSaidas() {
    const rows = await DB.consultar(
      "SELECT to_char(data_movimento,'YYYY-MM') AS mes, " +
      "COALESCE(SUM(CASE WHEN tipo='ENTRADA' THEN valor ELSE 0 END),0) AS entradas, " +
      "COALESCE(SUM(CASE WHEN categoria='DESEMBOLSO' THEN valor ELSE 0 END),0) AS emprestimos, " +
      "COALESCE(SUM(CASE WHEN categoria='DESPESA' THEN valor ELSE 0 END),0) AS despesas " +
      "FROM caixa WHERE data_movimento >= date_trunc('month', CURRENT_DATE) - interval '5 months' " +
      "GROUP BY mes ORDER BY mes", []);
    const meses = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
    const mapa = {};
    rows.forEach((r) => mapa[r.mes] = { entradas: Number(r.entradas), emprestimos: Number(r.emprestimos), despesas: Number(r.despesas) });
    const out = [];
    const d = new Date(); d.setDate(1);
    const lista = [];
    for (let i = 5; i >= 0; i--) { const m = new Date(d); m.setMonth(d.getMonth() - i); lista.push(m); }
    for (const m of lista) {
      const chave = m.getFullYear() + "-" + String(m.getMonth() + 1).padStart(2, "0");
      const v = mapa[chave] || { entradas: 0, emprestimos: 0, despesas: 0 };
      out.push({ mes: meses[m.getMonth()], entradas: v.entradas, emprestimos: v.emprestimos, despesas: v.despesas });
    }
    return out;
  }

  // Evolução do saldo em caixa nos últimos 30 dias (saldo acumulado por dia)
  async function graficoEvolucaoCaixa() {
    const [ini, diarios] = await Promise.all([DB.consultar(
      "SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' THEN valor ELSE -valor END),0) AS s FROM caixa WHERE data_movimento < CURRENT_DATE - interval '29 days'", []),
      DB.consultar(
      "SELECT data_movimento::date AS dia, SUM(CASE WHEN tipo='ENTRADA' THEN valor ELSE -valor END) AS net " +
      "FROM caixa WHERE data_movimento >= CURRENT_DATE - interval '29 days' GROUP BY dia ORDER BY dia", [])]);
    const inicial = Number(ini[0].s);
    const mapa = {}; diarios.forEach((r) => mapa[Regras.dataBase(r.dia)] = Number(r.net));
    const out = []; let saldo = inicial;
    for (let i = 29; i >= 0; i--) {
      const dt = new Date(); dt.setDate(dt.getDate() - i);
      const iso = Regras.isoLocal(dt);
      saldo += (mapa[iso] || 0);
      out.push({ dia: iso, saldo: Regras.arredondar(saldo) });
    }
    return out;
  }

  // ---------- Balanço de um período (filtro de datas do Balanço) ----------
  // Empréstimos do período: capital e margem pelos aprovados nesse período (data de aprovação/desembolso);
  // estados pelos pedidos feitos nesse período (data do pedido).
  async function balancoEmprestimosPeriodo(de, ate) {
    const r = (await DB.consultar(
      "SELECT " +
      "COALESCE(SUM(CASE WHEN status IN ('APROVADO','PAGO') AND data_aprovacao::date BETWEEN ?::date AND ?::date THEN valor_solicitado END),0) AS capital," +
      "COALESCE(SUM(CASE WHEN status IN ('APROVADO','PAGO') AND data_aprovacao::date BETWEEN ?::date AND ?::date THEN valor_total - valor_solicitado END),0) AS margem," +
      "COUNT(CASE WHEN status IN ('APROVADO','PAGO') AND data_aprovacao::date BETWEEN ?::date AND ?::date THEN 1 END) AS aprovados," +
      "COUNT(CASE WHEN status='PENDENTE' AND data_solicitacao::date BETWEEN ?::date AND ?::date THEN 1 END) AS pendentes," +
      "COUNT(CASE WHEN status='REJEITADO' AND COALESCE(rejeitado_em, data_solicitacao)::date BETWEEN ?::date AND ?::date THEN 1 END) AS rejeitados," +
      "COUNT(CASE WHEN status='CANCELADO' AND data_solicitacao::date BETWEEN ?::date AND ?::date THEN 1 END) AS cancelados " +
      "FROM emprestimos", [de, ate, de, ate, de, ate, de, ate, de, ate, de, ate]))[0];
    return { capital: Number(r.capital), margem: Number(r.margem), aprovados: Number(r.aprovados),
      pendentes: Number(r.pendentes), rejeitados: Number(r.rejeitados), cancelados: Number(r.cancelados) };
  }

  // Caixa de um período: saldo no início, entradas/saídas por tipo e saldo no fim
  async function caixaPeriodo(de, ate) {
    const [ab, rr] = await Promise.all([
      DB.consultar("SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' THEN valor ELSE -valor END),0) AS s FROM caixa WHERE data_movimento::date < ?::date", [de]),
      DB.consultar(
        "SELECT " +
        "COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND categoria='PRESTACAO' THEN valor ELSE 0 END),0) AS prest," +
        "COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND COALESCE(categoria,'')<>'PRESTACAO' THEN valor ELSE 0 END),0) AS outras," +
        "COALESCE(SUM(CASE WHEN tipo='SAIDA' AND categoria='DESEMBOLSO' THEN valor ELSE 0 END),0) AS emp," +
        "COALESCE(SUM(CASE WHEN tipo='SAIDA' AND COALESCE(categoria,'')<>'DESEMBOLSO' THEN valor ELSE 0 END),0) AS desp " +
        "FROM caixa WHERE data_movimento::date BETWEEN ?::date AND ?::date", [de, ate])]);
    const abertura = Number(ab[0].s), r = rr[0];
    const prestacoes = Number(r.prest), outras = Number(r.outras), emprestimos = Number(r.emp), despesas = Number(r.desp);
    return { de, ate, abertura, prestacoes, outras, emprestimos, despesas,
      fecho: Regras.arredondar(abertura + prestacoes + outras - emprestimos - despesas) };
  }

  // Entradas vs Saídas de um período: por dia (até 31 dias), por semana (até ~4 meses) ou por mês
  async function graficoEntradasSaidasPeriodo(de, ate) {
    const dias = Regras.diasEntre(de, ate) + 1;
    const modo = dias <= 31 ? "dia" : dias <= 124 ? "semana" : "mes";
    const chaveSql = modo === "dia" ? "to_char(data_movimento,'YYYY-MM-DD')"
      : modo === "semana" ? "to_char(date_trunc('week', data_movimento),'YYYY-MM-DD')" : "to_char(data_movimento,'YYYY-MM')";
    const rows = await DB.consultar(
      "SELECT " + chaveSql + " AS k, " +
      "COALESCE(SUM(CASE WHEN tipo='ENTRADA' THEN valor ELSE 0 END),0) AS entradas, " +
      "COALESCE(SUM(CASE WHEN categoria='DESEMBOLSO' THEN valor ELSE 0 END),0) AS emprestimos, " +
      "COALESCE(SUM(CASE WHEN categoria='DESPESA' THEN valor ELSE 0 END),0) AS despesas " +
      "FROM caixa WHERE data_movimento::date BETWEEN ?::date AND ?::date GROUP BY k ORDER BY k", [de, ate]);
    const mapa = {};
    rows.forEach((r) => mapa[r.k] = { entradas: Number(r.entradas), emprestimos: Number(r.emprestimos), despesas: Number(r.despesas) });
    const meses = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
    const zero = { entradas: 0, emprestimos: 0, despesas: 0 };
    const out = [];
    if (modo === "dia") {
      for (let d = de; d <= ate; d = Regras.somaDias(d, 1)) out.push({ mes: d.slice(8, 10) + "/" + d.slice(5, 7), ...(mapa[d] || zero) });
    } else if (modo === "semana") {
      // segunda-feira da semana de "de" (como o date_trunc('week') da base)
      const dt = new Date(de + "T00:00:00"); dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7));
      for (let d = Regras.isoLocal(dt); d <= ate; d = Regras.somaDias(d, 7)) out.push({ mes: d.slice(8, 10) + "/" + d.slice(5, 7), ...(mapa[d] || zero) });
    } else {
      let y = Number(de.slice(0, 4)), m = Number(de.slice(5, 7));
      const yF = Number(ate.slice(0, 4)), mF = Number(ate.slice(5, 7));
      while (y < yF || (y === yF && m <= mF)) {
        const k = y + "-" + String(m).padStart(2, "0");
        out.push({ mes: meses[m - 1] + (yF !== Number(de.slice(0, 4)) ? " " + String(y).slice(2) : ""), ...(mapa[k] || zero) });
        m++; if (m > 12) { m = 1; y++; }
      }
    }
    return { modo, pontos: out };
  }

  // Saldo em caixa no fim de cada dia do período
  async function graficoEvolucaoCaixaPeriodo(de, ate) {
    const [ini, diarios] = await Promise.all([
      DB.consultar("SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' THEN valor ELSE -valor END),0) AS s FROM caixa WHERE data_movimento::date < ?::date", [de]),
      DB.consultar("SELECT data_movimento::date AS dia, SUM(CASE WHEN tipo='ENTRADA' THEN valor ELSE -valor END) AS net " +
        "FROM caixa WHERE data_movimento::date BETWEEN ?::date AND ?::date GROUP BY dia ORDER BY dia", [de, ate])]);
    const mapa = {}; diarios.forEach((r) => mapa[Regras.dataBase(r.dia)] = Number(r.net));
    const out = []; let saldo = Number(ini[0].s);
    for (let d = de; d <= ate; d = Regras.somaDias(d, 1)) { saldo += (mapa[d] || 0); out.push({ dia: d, saldo: Regras.arredondar(saldo) }); }
    return out;
  }

  // Top 5 clientes do período (capital dos empréstimos aprovados nesse período)
  async function topClientesPeriodo(de, ate) {
    return (await DB.consultar(
      "SELECT c.nome, SUM(e.valor_solicitado) AS total FROM emprestimos e JOIN clientes c ON c.id = e.cliente_id " +
      "WHERE e.status IN ('APROVADO','PAGO') AND e.data_aprovacao::date BETWEEN ?::date AND ?::date " +
      "GROUP BY c.id, c.nome ORDER BY total DESC LIMIT 5", [de, ate]))
      .map((r) => ({ nome: r.nome, total: Number(r.total) }));
  }

  // Últimos lançamentos do período
  async function ultimosMovimentosPeriodo(de, ate, quantidade) {
    return (await DB.consultar(
      "SELECT id, tipo, valor, justificativa, categoria, data_movimento, registado_por FROM caixa " +
      "WHERE NOT oculto AND data_movimento::date BETWEEN ?::date AND ?::date ORDER BY data_movimento DESC, id DESC LIMIT ?",
      [de, ate, quantidade || 6]))
      .map((r) => ({ id: Number(r.id), tipo: r.tipo, valor: Number(r.valor), justificativa: r.justificativa,
        categoria: r.categoria, dataMovimento: r.data_movimento, registadoPor: r.registado_por }));
  }

  async function topClientes() {
    return (await DB.consultar(
      "SELECT c.nome, SUM(e.valor_solicitado) AS total FROM emprestimos e JOIN clientes c ON c.id = e.cliente_id " +
      "WHERE e.status IN ('APROVADO','PAGO') GROUP BY c.id, c.nome ORDER BY total DESC LIMIT 5", []))
      .map((r) => ({ nome: r.nome, total: Number(r.total) }));
  }

  // ---------- Clientes ----------
  const SELECT_CLIENTE =
    "SELECT c.id, c.usuario_id, c.nome, u.telefone, c.morada, c.renda_diaria, c.tipo_negocio, c.local_negocio, " +
    "c.coabitantes, c.classificacao, u.data_criacao FROM clientes c JOIN usuarios u ON u.id = c.usuario_id ";

  function lerCliente(r) {
    return {
      id: Number(r.id), usuarioId: Number(r.usuario_id), nome: r.nome, telefone: r.telefone,
      morada: r.morada, rendaDiaria: Number(r.renda_diaria || 0), tipoNegocio: r.tipo_negocio,
      localNegocio: r.local_negocio, coabitantes: r.coabitantes, classificacao: r.classificacao,
      dataRegisto: Regras.dataBase(r.data_criacao),   // dia em que a conta do cliente foi criada
      emDivida: 0, prestacoesEmAtraso: 0, prestacoesPorPagar: 0, emprestimos: 0,
    };
  }

  async function listarClientes(filtro) {
    const f = "%" + (filtro || "").trim() + "%";
    // as três consultas ao mesmo tempo
    const [rows, porPagar, contagens] = await Promise.all([
      DB.consultar(SELECT_CLIENTE +
        "WHERE c.nome ILIKE ? OR u.telefone ILIKE ? OR c.local_negocio ILIKE ? OR c.tipo_negocio ILIKE ? ORDER BY c.nome", [f, f, f, f]),
      listarPorPagar(),
      DB.consultar("SELECT cliente_id, COUNT(*) AS n FROM emprestimos WHERE status IN ('APROVADO','PAGO') GROUP BY cliente_id", []),
    ]);
    const lista = rows.map(lerCliente);
    const porId = new Map(lista.map((c) => [c.id, c]));
    const hoje = Regras.hojeISO();
    for (const p of porPagar) {
      const c = porId.get(p.clienteId);
      if (!c) continue;
      c.emDivida += Regras.emFalta(p, hoje);
      c.prestacoesPorPagar++;
      if (Regras.diasAtraso(p.vencimento, hoje) > 0) c.prestacoesEmAtraso++;
    }
    for (const c of lista) c.emDivida = Regras.arredondar(c.emDivida);
    for (const r of contagens) {
      const c = porId.get(Number(r.cliente_id));
      if (c) c.emprestimos = Number(r.n);
    }
    return lista;
  }

  // ---------- Empréstimos ----------
  const SELECT_EMP =
    "SELECT e.id, e.cliente_id, c.nome, c.classificacao, u.telefone, e.valor_solicitado, e.taxa_assistencia, e.valor_total, " +
    "e.tipo_pagamento, e.data_solicitacao, e.data_aprovacao, e.bens_garantia, e.status, e.criado_por " +
    "FROM emprestimos e JOIN clientes c ON c.id = e.cliente_id JOIN usuarios u ON u.id = c.usuario_id ";

  function lerEmp(r) {
    return {
      id: Number(r.id), clienteId: Number(r.cliente_id), nomeCliente: r.nome, classificacao: r.classificacao, telefoneCliente: r.telefone,
      capital: Number(r.valor_solicitado), taxaAssistencia: Number(r.taxa_assistencia || 0),
      totalAPagar: Number(r.valor_total), modalidade: r.tipo_pagamento,
      dataPedido: Regras.dataBase(r.data_solicitacao), dataAprovacao: Regras.dataBase(r.data_aprovacao),
      bensGarantia: r.bens_garantia, estado: r.status, criadoPor: r.criado_por,
      jaPago: 0, emFalta: 0, prestacoesPagas: 0, totalPrestacoes: 0, prestacoesEmAtraso: 0,
    };
  }

  async function listarEmprestimos() {
    const lista = (await DB.consultar(SELECT_EMP + "WHERE e.status <> 'REJEITADO' ORDER BY e.id DESC", [])).map(lerEmp);
    if (!lista.length) return lista;
    const ids = lista.map((e) => e.id);
    const porId = new Map(lista.map((e) => [e.id, e]));
    const hoje = Regras.hojeISO();
    const prest = (await consultarPrest(SELECT_PREST +
      "WHERE p.emprestimo_id = ANY(?::int[]) ORDER BY p.emprestimo_id, p.numero_prestacao",
      ["{" + ids.join(",") + "}"])).map(lerPrest);
    for (const p of prest) {
      const e = porId.get(p.emprestimoId);
      if (!e) continue;
      e.totalPrestacoes++;
      if (p.estado === "PAGO") { e.prestacoesPagas++; e.jaPago += p.valorPago; }
      else {
        e.emFalta += Regras.emFalta(p, hoje);
        if (Regras.diasAtraso(p.vencimento, hoje) > 0) e.prestacoesEmAtraso++;
      }
    }
    for (const e of lista) { e.emFalta = Regras.arredondar(e.emFalta); e.jaPago = Regras.arredondar(e.jaPago); }
    return lista;
  }

  // ---------- Caixa ----------
  async function saldoCaixa() {
    const r = (await DB.consultar(
      "SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' THEN valor END),0) AS entradas, " +
      "COALESCE(SUM(CASE WHEN tipo='SAIDA' THEN valor END),0) AS saidas FROM caixa", []))[0];
    const entradas = Number(r.entradas), saidas = Number(r.saidas);
    return { entradas, saidas, saldo: Regras.arredondar(entradas - saidas) };
  }

  // Resumo do caixa de um dia (saldo de abertura, entradas/saídas por tipo, saldo de fecho)
  async function caixaDoDia(diaISO) {
    const dia = diaISO || Regras.hojeISO();
    const abertura = Number((await DB.consultar(
      "SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' THEN valor ELSE -valor END),0) AS s FROM caixa WHERE data_movimento::date < ?::date", [dia]))[0].s);
    const r = (await DB.consultar(
      "SELECT " +
      "COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND categoria='PRESTACAO' THEN valor ELSE 0 END),0) AS prest," +
      "COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND COALESCE(categoria,'')<>'PRESTACAO' THEN valor ELSE 0 END),0) AS outras," +
      "COALESCE(SUM(CASE WHEN tipo='SAIDA' AND categoria='DESEMBOLSO' THEN valor ELSE 0 END),0) AS emp," +
      "COALESCE(SUM(CASE WHEN tipo='SAIDA' AND COALESCE(categoria,'')<>'DESEMBOLSO' THEN valor ELSE 0 END),0) AS desp " +
      "FROM caixa WHERE data_movimento::date = ?::date", [dia]))[0];
    const prestacoes = Number(r.prest), outras = Number(r.outras), emprestimos = Number(r.emp), despesas = Number(r.desp);
    return { dia, abertura, prestacoes, outras, emprestimos, despesas,
      fecho: Regras.arredondar(abertura + prestacoes + outras - emprestimos - despesas) };
  }

  async function ultimosMovimentos(quantidade) {
    return (await DB.consultar(
      "SELECT id, tipo, valor, justificativa, categoria, data_movimento, registado_por " +
      "FROM caixa WHERE NOT oculto ORDER BY id DESC LIMIT ?", [quantidade || 50]))
      .map((r) => ({
        id: Number(r.id), tipo: r.tipo, valor: Number(r.valor), justificativa: r.justificativa,
        categoria: r.categoria, dataMovimento: r.data_movimento, registadoPor: r.registado_por,
      }));
  }

  // ---------- Registar pagamento (transação, fiel ao PrestacaoDao) ----------
  async function registarPagamento(prestacaoId, valorPedido, registadoPor, diaISO) {
    const hoje = Regras.hojeISO();
    const dia = diaISO || hoje;
    let valor = Regras.arredondar(valorPedido);
    if (!(valor > 0)) return { ok: false, msg: "Indique um valor válido, maior que zero." };
    if (Regras.diasEntre(hoje, dia) > 0) return { ok: false, msg: "A data do pagamento não pode ser depois de hoje." };

    const escolhidaRows = (await consultarPrest(SELECT_PREST + "WHERE p.id = ?", [prestacaoId])).map(lerPrest);
    if (!escolhidaRows.length) return { ok: false, msg: "A prestação já não existe." };
    const primeira = escolhidaRows[0];
    if (primeira.estado === "PAGO") return { ok: false, msg: "Esta prestação já está paga." };

    const minimoR = await DB.consultar(
      "SELECT e.data_aprovacao FROM prestacoes p JOIN emprestimos e ON e.id = p.emprestimo_id WHERE p.id = ?", [prestacaoId]);
    const minimo = minimoR.length ? Regras.dataBase(minimoR[0].data_aprovacao) : null;
    if (minimo && Regras.diasEntre(minimo, dia) < 0)
      return { ok: false, msg: "A data do pagamento não pode ser antes do desembolso do empréstimo (" + Regras.data(minimo) + ")." };

    // A escolhida e as seguintes primeiro; depois alguma anterior ainda por pagar
    const aPagar = (await consultarPrest(SELECT_PREST +
      "WHERE p.emprestimo_id = ? AND p.status='PENDENTE' ORDER BY (p.numero_prestacao < ?), p.numero_prestacao",
      [primeira.emprestimoId, primeira.numero])).map(lerPrest);

    let divida = 0;
    for (const p of aPagar) divida += Regras.emFalta(p, dia);
    divida = Regras.arredondar(divida);
    const excedente = valor > divida + 0.005 ? Regras.arredondar(valor - divida) : 0;

    let restante = valor, pagas = 0;
    const comandos = [];
    const aplicadas = [];   // {id, valor}
    for (const p of aPagar) {
      if (restante <= 0.005) break;
      const falta = Regras.emFalta(p, dia);
      if (restante + 0.005 >= falta) {
        comandos.push({
          sql: "UPDATE prestacoes SET valor_pago=?, multa_congelada=?, status='PAGO', data_pagamento=? WHERE id=?",
          params: [Regras.arredondar(p.valorPago + falta), Regras.multaPrestacao(p, dia), dia, p.id],
        });
        aplicadas.push({ id: p.id, valor: Regras.arredondar(falta) });
        restante = Regras.arredondar(restante - falta);
        pagas++;
      } else {
        comandos.push({
          sql: "UPDATE prestacoes SET valor_pago=? WHERE id=?",
          params: [Regras.arredondar(p.valorPago + restante), p.id],
        });
        aplicadas.push({ id: p.id, valor: Regras.arredondar(restante) });
        restante = 0;
      }
    }

    // Entrada no caixa
    const dataMov = dia !== hoje ? (dia + " " + new Date().toTimeString().slice(0, 8)) : null;
    if (dataMov) {
      comandos.push({
        sql: "INSERT INTO caixa (tipo, valor, justificativa, categoria, emprestimo_id, registado_por, data_movimento) " +
             "VALUES ('ENTRADA', ?, ?, 'PRESTACAO', ?, ?, ?)",
        params: [Regras.arredondar(valor - excedente),
          "Pagamento de Prestação - Empréstimo #" + primeira.emprestimoId + " - " + primeira.nomeCliente,
          primeira.emprestimoId, registadoPor, dataMov],
      });
    } else {
      comandos.push({
        sql: "INSERT INTO caixa (tipo, valor, justificativa, categoria, emprestimo_id, registado_por) " +
             "VALUES ('ENTRADA', ?, ?, 'PRESTACAO', ?, ?)",
        params: [Regras.arredondar(valor - excedente),
          "Pagamento de Prestação - Empréstimo #" + primeira.emprestimoId + " - " + primeira.nomeCliente,
          primeira.emprestimoId, registadoPor],
      });
    }
    for (const a of aplicadas) {
      comandos.push({
        sql: "INSERT INTO pagamentos_aplicados (caixa_id, prestacao_id, valor) " +
             "VALUES (currval(pg_get_serial_sequence('caixa','id')), ?, ?)",
        params: [a.id, a.valor],
      });
    }

    // Excedente -> poupança do cliente
    if (excedente > 0) {
      const desc = "Excedente do pagamento do empréstimo #" + primeira.emprestimoId;
      // Como no PC: origem_caixa_id = o pagamento (é o último caixa inserido até aqui) e
      // caixa_id = o lançamento do depósito (preenchido logo a seguir). Assim, apagar o pagamento também tira o depósito.
      comandos.push({
        sql: "INSERT INTO poupanca_clientes (cliente_id, tipo, valor, emprestimo_id, descricao, registado_por, origem_caixa_id) " +
             "VALUES (?, 'DEPOSITO', ?, ?, ?, ?, currval(pg_get_serial_sequence('caixa','id')))",
        params: [primeira.clienteId, excedente, primeira.emprestimoId, desc, registadoPor],
      });
      if (dataMov) {
        comandos.push({
          sql: "INSERT INTO caixa (tipo, valor, justificativa, categoria, registado_por, data_movimento) " +
               "VALUES ('ENTRADA', ?, ?, 'POUPANCA', ?, ?)",
          params: [excedente, "Depósito na poupança - " + primeira.nomeCliente, registadoPor, dataMov],
        });
      } else {
        comandos.push({
          sql: "INSERT INTO caixa (tipo, valor, justificativa, categoria, registado_por) " +
               "VALUES ('ENTRADA', ?, ?, 'POUPANCA', ?)",
          params: [excedente, "Depósito na poupança - " + primeira.nomeCliente, registadoPor],
        });
      }
      comandos.push({
        sql: "UPDATE poupanca_clientes SET caixa_id = currval(pg_get_serial_sequence('caixa','id')) " +
             "WHERE id = currval(pg_get_serial_sequence('poupanca_clientes','id'))",
        params: [],
      });
    }

    // Liquidar o empréstimo se já não houver prestações por pagar depois deste lote
    const restamIds = aplicadas.filter((a) => {
      const p = aPagar.find((x) => x.id === a.id);
      return p && Regras.arredondar(p.valorPago + a.valor) + 0.005 < Regras.arredondar(p.valor + Regras.multaPrestacao(p, dia));
    });
    const pendentesDepois = aPagar.filter((p) => !aplicadas.find((a) => a.id === p.id)).length + restamIds.length;
    const liquidado = excedente > 0 || pendentesDepois === 0;
    if (liquidado) {
      comandos.push({ sql: "UPDATE emprestimos SET status='PAGO' WHERE id=?", params: [primeira.emprestimoId] });
    }

    await DB.lote(comandos);

    let msg = "Pagamento de " + Regras.mt(valor) + " registado.";
    if (pagas > 1) msg += " " + pagas + " prestações ficaram pagas.";
    else if (pagas === 0) msg += " Pagamento parcial: a prestação continua por pagar.";
    if (liquidado) msg += " O empréstimo ficou totalmente pago!";
    if (excedente > 0) msg += " Sobraram " + Regras.mt(excedente) + ": ficaram na Poupança do cliente.";
    if (dia !== hoje) msg += " Data do pagamento: " + Regras.data(dia) + ".";
    return { ok: true, msg };
  }

  // ---------- Clientes: escrita ----------
  function codigoAcesso() { return String(Math.floor(Math.random() * 1000000)).padStart(6, "0"); }

  function validarCliente(c) {
    if (!c.nome || c.nome.trim().length < 3) return "Indique o nome completo do cliente.";
    const tel = (c.telefone || "").replace(/ /g, "");
    if (!/^\d{9,12}$/.test(tel)) return "Indique um telefone válido (só números, ex.: 841234567).";
    if (!c.morada || !c.morada.trim()) return "Indique a morada do cliente.";
    if (!(Number(c.rendaDiaria || 0) >= 0)) return "A renda diária tem de ser um número (0 ou mais).";
    return null;
  }

  async function registarCliente(c, registadoPor) {
    const erro = validarCliente(c);
    if (erro) return { ok: false, msg: erro };
    const telefone = c.telefone.replace(/ /g, "");
    const codigo = codigoAcesso();
    const h = await Regras.hash(codigo);
    try {
      await DB.executar(
        "WITH conta AS (INSERT INTO usuarios (telefone, nome_exibicao, senha_hash, tipo_usuario) VALUES (?, ?, ?, 'CLIENTE') RETURNING id) " +
        "INSERT INTO clientes (usuario_id, nome, morada, renda_diaria, tipo_negocio, local_negocio, coabitantes, classificacao, registado_por) " +
        "SELECT id, ?, ?, ?::numeric, ?, ?, ?, 'NOVO', ? FROM conta",
        [telefone, c.nome.trim(), h, c.nome.trim(), c.morada.trim(), c.rendaDiaria || 0,
         (c.tipoNegocio || "").trim() || "Geral", (c.localNegocio || "").trim(), (c.coabitantes || "").trim(), registadoPor]);
      return { ok: true, msg: "Cliente registado. Código de acesso do cliente: " + codigo, codigo };
    } catch (e) {
      if (e.code && e.code.startsWith("23")) return { ok: false, msg: "Já existe uma conta com o telefone " + telefone + "." };
      return { ok: false, msg: e.message };
    }
  }

  async function atualizarCliente(c) {
    const erro = validarCliente(c);
    if (erro) return { ok: false, msg: erro };
    await DB.executar(
      "UPDATE clientes SET nome=?, morada=?, renda_diaria=?, tipo_negocio=?, local_negocio=?, coabitantes=? WHERE id=?",
      [c.nome.trim(), c.morada.trim(), c.rendaDiaria || 0, (c.tipoNegocio || "").trim(),
       (c.localNegocio || "").trim(), (c.coabitantes || "").trim(), c.id]);
    return { ok: true, msg: "Dados do cliente atualizados." };
  }

  async function novoCodigoAcesso(clienteId, usuarioId) {
    const codigo = codigoAcesso();
    const h = await Regras.hash(codigo);
    const r = await DB.executar("UPDATE usuarios SET senha_hash=? WHERE id=? AND tipo_usuario='CLIENTE'", [h, usuarioId]);
    return r.afetadas === 1 ? { ok: true, msg: "Novo código de acesso: " + codigo, codigo } : { ok: false, msg: "Não foi possível gerar o código." };
  }

  async function eliminarCliente(usuarioId) {
    const r = await DB.executar("DELETE FROM usuarios WHERE id=? AND tipo_usuario='CLIENTE'", [usuarioId]);
    return r.afetadas === 1 ? { ok: true, msg: "Cliente eliminado." } : { ok: false, msg: "Não foi possível eliminar o cliente." };
  }

  async function poupancaSaldo(clienteId) {
    try {
      const r = await DB.consultar(
        "SELECT COALESCE(SUM(CASE WHEN tipo='DEPOSITO' THEN valor ELSE -valor END),0) AS saldo FROM poupanca_clientes WHERE cliente_id=?", [clienteId]);
      return r.length ? Regras.arredondar(Number(r[0].saldo)) : 0;
    } catch (e) { return 0; }
  }

  // ---------- Empréstimos: escrita ----------
  async function clienteTemPendente(clienteId) {
    const r = await DB.consultar("SELECT id FROM emprestimos WHERE cliente_id=? AND status='PENDENTE' LIMIT 1", [clienteId]);
    return r.length ? Number(r[0].id) : 0;
  }

  // dataPedidoISO: dia do pedido (por omissão hoje); pode ser até Regras.DIAS_PEDIDO_ANTES dias antes de hoje
  async function pedirEmprestimo(clienteId, capital, modalidade, bensGarantia, criadoPor, dataPedidoISO) {
    const ev = Regras.validarValor(capital);
    if (ev) return { ok: false, msg: ev };
    if (modalidade !== "PARCELADO" && modalidade !== "UNICO") return { ok: false, msg: "Escolha a modalidade de pagamento." };
    if (!bensGarantia || bensGarantia.trim().length < 3) return { ok: false, msg: "Indique os bens dados como garantia." };
    const pend = await clienteTemPendente(clienteId);
    if (pend) return { ok: false, msg: "Este cliente já tem um pedido à espera de aprovação (nº " + pend + ")." };
    const porPagar = (await listarPorPagar()).filter((p) => p.clienteId === clienteId).length;
    if (porPagar) return { ok: false, msg: "O cliente ainda tem prestações por pagar. Pague toda a dívida antes de um novo crédito." };

    capital = Regras.arredondar(capital);
    const hojeReal = Regras.hojeISO(), minimo = Regras.somaDias(hojeReal, -Regras.DIAS_PEDIDO_ANTES);
    const hoje = dataPedidoISO || hojeReal;   // data do pedido
    if (hoje > hojeReal || hoje < minimo)
      return { ok: false, msg: "A data do pedido tem de estar entre " + Regras.data(minimo) + " e " + Regras.data(hojeReal) + " (até " + Regras.DIAS_PEDIDO_ANTES + " dias antes de hoje)." };
    const r = await DB.executar(
      "INSERT INTO emprestimos (cliente_id, valor_solicitado, taxa_assistencia, valor_total, tipo_pagamento, data_solicitacao, bens_garantia, status, criado_por) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDENTE', ?) RETURNING id",
      [clienteId, capital, Regras.taxaAssistencia(capital), Regras.totalAPagar(capital), modalidade, hoje, bensGarantia.trim(), criadoPor]);
    const id = r.linhas.length ? r.linhas[0][0] : "";
    return { ok: true, msg: "Pedido nº " + id + " enviado! Fica à espera da aprovação (até " + Regras.data(Regras.limiteAprovacao(hoje)) + ")." };
  }

  async function listarPendentes() {
    return (await DB.consultar(SELECT_EMP + "WHERE e.status='PENDENTE' ORDER BY e.data_solicitacao, e.id", [])).map(lerEmp);
  }

  async function aprovar(emp, administrador, capital, modalidade, dataAprovacaoISO) {
    if (emp.estado !== "PENDENTE") return { ok: false, msg: "Este pedido já não está pendente." };
    const hoje = Regras.hojeISO();
    const limite = Regras.limiteAprovacao(emp.dataPedido);
    if (Regras.diasEntre(limite, hoje) > 0) return { ok: false, msg: "O prazo para aprovar este pedido terminou a " + Regras.data(limite) + "." };
    const ev = Regras.validarValor(capital);
    if (ev) return { ok: false, msg: ev };
    capital = Regras.arredondar(capital);
    const divida = (await listarPorPagar()).filter((p) => p.clienteId === emp.clienteId).length;
    if (divida) return { ok: false, msg: "O cliente ainda tem prestações por pagar. Só se aprova um novo crédito depois de pagar toda a dívida." };

    let poupanca = await poupancaSaldo(emp.clienteId);

    const dataAp = dataAprovacaoISO || (emp.dataPedido && emp.dataPedido < hoje ? emp.dataPedido : hoje);
    const maxAp = limite < hoje ? limite : hoje;
    const minAp = Regras.somaDias(hoje, -Regras.DIAS_APROVACAO_ANTES);
    if (dataAp < minAp || dataAp > maxAp)
      return { ok: false, msg: "A data de aprovação tem de estar entre " + Regras.data(minAp) + " e " + Regras.data(maxAp) + "." };
    // Aprovado antes da data do pedido: o pedido passa a ter essa data e as prestações contam a partir dela
    const recua = !!emp.dataPedido && dataAp < emp.dataPedido;
    const inicioPlano = recua ? dataAp : emp.dataPedido;
    const horaAgora = new Date().toTimeString().slice(0, 8);
    const comandos = [];
    comandos.push({
      sql: "UPDATE emprestimos SET status='APROVADO', valor_solicitado=?, taxa_assistencia=?, valor_total=?, tipo_pagamento=?, data_aprovacao=?, data_solicitacao=?, processado_por=? WHERE id=?",
      params: [capital, Regras.taxaAssistencia(capital), Regras.totalAPagar(capital), modalidade, dataAp, inicioPlano, administrador, emp.id],
    });
    comandos.push({
      sql: "INSERT INTO caixa (tipo, valor, justificativa, categoria, emprestimo_id, registado_por, data_movimento) VALUES ('SAIDA', ?, ?, 'DESEMBOLSO', ?, ?, ?)",
      params: [capital, "Desembolso do Empréstimo #" + emp.id + " - Cliente: " + emp.nomeCliente, emp.id, administrador, dataAp + " " + horaAgora],
    });

    let restante = poupanca, usado = 0, quitadas = 0, linhasN = 0;
    const numeros = [];
    for (const linha of Regras.plano(capital, modalidade, inicioPlano)) {
      linhasN++;
      const campos = { valor_pago: 0, status: "PENDENTE", multa_congelada: null, data_pagamento: null };
      if (restante > 0.005) {
        const aplicar = Regras.arredondar(Math.min(restante, linha.valor));
        campos.valor_pago = aplicar;
        if (aplicar + 0.005 >= linha.valor) { campos.status = "PAGO"; campos.multa_congelada = 0; campos.data_pagamento = dataAp; quitadas++; }
        restante = Regras.arredondar(restante - aplicar);
        usado = Regras.arredondar(usado + aplicar);
        numeros.push(linha.numero);
      }
      comandos.push({
        sql: "INSERT INTO prestacoes (emprestimo_id, numero_prestacao, data_vencimento, valor_esperado, status, valor_pago, multa_congelada, data_pagamento) VALUES (?,?,?,?,?,?,?,?)",
        params: [emp.id, linha.numero, linha.vencimento, linha.valor, campos.status, campos.valor_pago, campos.multa_congelada, campos.data_pagamento],
      });
    }

    if (usado > 0) {
      const nums = numeros.join(",");
      const det = numeros.map((n) => n + "ª").join(", ");
      const uma = numeros.length === 1;
      const detalhe = (uma ? "" : "prestações ") + det + (uma ? " prestação" : "");
      comandos.push({
        sql: "INSERT INTO poupanca_clientes (cliente_id, tipo, valor, emprestimo_id, prestacao_numero, descricao, registado_por, data_movimento) VALUES (?, 'USO', ?, ?, ?, ?, ?, ?)",
        params: [emp.clienteId, usado, emp.id, nums, "Usado " + (uma ? "na " : "nas ") + detalhe + " do Empréstimo #" + emp.id, administrador, dataAp + " " + horaAgora],
      });
      comandos.push({
        sql: "INSERT INTO caixa (tipo, valor, justificativa, categoria, emprestimo_id, prestacao_numero, registado_por, data_movimento) VALUES ('SAIDA', ?, ?, 'POUPANCA', ?, ?, ?, ?)",
        params: [usado, "Uso da Poupança de Clientes " + (uma ? "na " : "nas ") + detalhe + " - Empréstimo #" + emp.id + " - Cliente: " + emp.nomeCliente, emp.id, nums, administrador, dataAp + " " + horaAgora],
      });
      comandos.push({
        sql: "INSERT INTO caixa (tipo, valor, justificativa, categoria, emprestimo_id, prestacao_numero, registado_por, data_movimento) VALUES ('ENTRADA', ?, ?, 'PRESTACAO', ?, ?, ?, ?)",
        params: [usado, "Pagamento " + (uma ? "da " : "das ") + detalhe + " com a poupança do cliente - Empréstimo #" + emp.id + " - Cliente: " + emp.nomeCliente, emp.id, nums, administrador, dataAp + " " + horaAgora],
      });
      if (quitadas === linhasN) comandos.push({ sql: "UPDATE emprestimos SET status='PAGO' WHERE id=?", params: [emp.id] });
    }

    // A classificação é automática (classificarClientes, de 5 em 5 dias); aqui só quem ainda não tem passa a NOVO
    comandos.push({
      sql: "UPDATE clientes SET classificacao='NOVO' WHERE id=? AND COALESCE(classificacao,'-') IN ('-','')",
      params: [emp.clienteId],
    });

    await DB.lote(comandos);
    let msg = "Pedido nº " + emp.id + " aprovado. Saíram " + Regras.mt(capital) + " do caixa e foram geradas as prestações.";
    if (usado > 0) msg += " O cliente tinha " + Regras.mt(usado) + " na Poupança: foi descontado na 1ª prestação.";
    return { ok: true, msg };
  }

  async function rejeitar(id, administrador) {
    const agora = Regras.agoraLocal();
    const r = await DB.executar("UPDATE emprestimos SET status='REJEITADO', processado_por=?, rejeitado_em=? WHERE id=? AND status='PENDENTE'", [administrador, agora, id]);
    return r.afetadas === 1 ? { ok: true, msg: "Pedido nº " + id + " rejeitado. Foi para a Lixeira." } : { ok: false, msg: "Este pedido já não está pendente." };
  }

  async function eliminarPendente(id) {
    const r = await DB.executar("DELETE FROM emprestimos WHERE id=? AND status='PENDENTE'", [id]);
    return r.afetadas === 1 ? { ok: true, msg: "Pedido nº " + id + " eliminado." } : { ok: false, msg: "Só é possível eliminar pedidos pendentes." };
  }

  async function anular(emp, quem) {
    if (emp.estado === "PENDENTE") return { ok: false, msg: 'Este pedido ainda está pendente: use "Eliminar pedido".' };
    if (emp.jaPago > 0) return { ok: false, msg: "Não é possível anular: este empréstimo já tem pagamentos registados." };
    await DB.lote([
      { sql: "INSERT INTO caixa_eliminados (caixa_id, tipo, valor, justificativa, categoria, emprestimo_id, data_movimento, registado_por, eliminado_por) " +
             "SELECT id, tipo, valor, justificativa, categoria, emprestimo_id, data_movimento, registado_por, ? FROM caixa WHERE emprestimo_id=? AND tipo='SAIDA'", params: [quem, emp.id] },
      { sql: "DELETE FROM caixa WHERE emprestimo_id=? AND tipo='SAIDA'", params: [emp.id] },
      { sql: "DELETE FROM prestacoes WHERE emprestimo_id=?", params: [emp.id] },
      { sql: "DELETE FROM emprestimos WHERE id=?", params: [emp.id] },
    ]);
    return { ok: true, msg: "Empréstimo nº " + emp.id + " anulado. O desembolso foi para o Lixo do Caixa." };
  }

  // ---------- Caixa: escrita ----------
  async function registarCaixa(tipo, valor, justificativa, diaISO, registadoPor) {
    valor = Regras.arredondar(valor);
    if (tipo !== "ENTRADA" && tipo !== "SAIDA") return { ok: false, msg: "Tipo de movimento inválido." };
    if (!(valor > 0)) return { ok: false, msg: "Indique um valor válido, maior que zero." };
    if (!justificativa || !justificativa.trim()) return { ok: false, msg: "Indique a justificação." };
    const data = (diaISO || Regras.hojeISO()) + " " + new Date().toTimeString().slice(0, 8);
    await DB.executar(
      "INSERT INTO caixa (tipo, valor, justificativa, categoria, registado_por, data_movimento) VALUES (?,?,?,?,?,?)",
      [tipo, valor, justificativa.trim(), tipo === "ENTRADA" ? "CAPITAL" : "DESPESA", registadoPor, data]);
    return { ok: true, msg: (tipo === "ENTRADA" ? "Entrada" : "Despesa") + " de " + Regras.mt(valor) + " registada." };
  }

  // ---------- Utilizadores ----------
  async function listarUtilizadores() {
    const principal = await idAdminPrincipal();
    const lista = (await DB.consultar(SELECT_USER + "WHERE u.tipo_usuario <> 'CLIENTE' ORDER BY u.tipo_usuario, u.telefone", [])).map(lerUser);
    for (const u of lista) u.principal = u.id === principal;
    return lista;
  }

  function permissoesParaBase(csv, perfil) {
    if (csv == null) return null;
    return csv.split(",").map((c) => {
      let x = c.trim();
      if (x === "COBRANCAS") x = perfil === "ADMIN" ? "PRESTACOES_DIA" : "COBRANCAS_HOJE";
      else if (x === "UTILIZADORES") x = "AGENTES";
      return x;
    }).filter(Boolean).join(",");
  }

  async function criarUtilizador(utilizador, nome, senha, perfil, permissoesCsv) {
    utilizador = (utilizador || "").trim();
    if (utilizador.length < 3) return { ok: false, msg: "O nome de utilizador deve ter pelo menos 3 caracteres." };
    if (!senha || senha.trim().length < 6) return { ok: false, msg: "A senha deve ter pelo menos 6 caracteres." };
    if (perfil !== "ADMIN" && perfil !== "AGENTE") return { ok: false, msg: "Perfil inválido." };
    const existe = await DB.consultar("SELECT 1 FROM usuarios WHERE LOWER(telefone)=LOWER(?)", [utilizador]);
    if (existe.length) return { ok: false, msg: "Já existe uma conta com esse nome de utilizador." };
    const h = await Regras.hash(senha);
    await DB.executar("INSERT INTO usuarios (telefone, nome_exibicao, senha_hash, tipo_usuario, permissoes) VALUES (?,?,?,?,?)",
      [utilizador, (nome || "").trim(), h, perfil, permissoesParaBase(permissoesCsv, perfil)]);
    return { ok: true, msg: "Utilizador " + utilizador + " criado." };
  }

  async function atualizarUtilizador(id, nome, perfil, ativo, permissoesCsv, novaSenha) {
    if (perfil !== "ADMIN" && perfil !== "AGENTE") return { ok: false, msg: "Perfil inválido." };
    const campos = ["nome_exibicao=?", "tipo_usuario=?", "ativo=?", "permissoes=?"];
    const params = [(nome || "").trim(), perfil, ativo, permissoesParaBase(permissoesCsv, perfil)];
    if (novaSenha && novaSenha.trim()) {
      if (novaSenha.trim().length < 6) return { ok: false, msg: "A senha deve ter pelo menos 6 caracteres." };
      campos.push("senha_hash=?"); params.push(await Regras.hash(novaSenha));
    }
    params.push(id);
    const r = await DB.executar("UPDATE usuarios SET " + campos.join(", ") + " WHERE id=? AND tipo_usuario <> 'CLIENTE'", params);
    return r.afetadas === 1 ? { ok: true, msg: "Utilizador atualizado." } : { ok: false, msg: "Não foi possível atualizar." };
  }

  async function eliminarUtilizador(id) {
    const r = await DB.executar("DELETE FROM usuarios WHERE id=? AND tipo_usuario <> 'CLIENTE'", [id]);
    return r.afetadas === 1 ? { ok: true, msg: "Utilizador eliminado." } : { ok: false, msg: "Não foi possível eliminar." };
  }

  async function alterarSenha(id, atual, nova) {
    if (!nova || nova.trim().length < 6) return { ok: false, msg: "A nova senha deve ter pelo menos 6 caracteres." };
    if (nova.trim() === (atual || "").trim()) return { ok: false, msg: "A nova senha tem de ser diferente da atual." };
    const r = await DB.executar("UPDATE usuarios SET senha_hash=? WHERE id=? AND senha_hash=?",
      [await Regras.hash(nova), id, await Regras.hash(atual || "")]);
    return r.afetadas === 1 ? { ok: true, msg: "Senha alterada." } : { ok: false, msg: "A senha atual não está correta." };
  }

  // ---------- Foto de perfil (coluna usuarios.foto = JPEG em base64) ----------
  async function fotoPerfil(id) {
    try {
      const r = await DB.consultar("SELECT COALESCE(foto,'') AS foto FROM usuarios WHERE id=?", [id]);
      return r.length ? r[0].foto : "";
    } catch (e) { return ""; }
  }
  async function guardarFoto(id, base64) {
    await DB.executar("UPDATE usuarios SET foto=? WHERE id=?", [base64, id]);
    return { ok: true, msg: "Foto de perfil atualizada." };
  }
  async function removerFoto(id) {
    await DB.executar("UPDATE usuarios SET foto=NULL WHERE id=?", [id]);
    return { ok: true, msg: "Foto removida." };
  }

  async function alterarNome(id, nome) {
    await DB.executar("UPDATE usuarios SET nome_exibicao=? WHERE id=?", [(nome || "").trim(), id]);
    return { ok: true, msg: "Nome atualizado." };
  }

  // ---------- Notificações ----------
  // Como no Android (NotificacaoDao): visíveis para a pessoa, últimos 60 dias, sem as que ela escreveu;
  // "lida"/"removida" ficam em notificacoes_lidas (a mesma notificação pode estar lida para uns e não para outros).
  const VISIVEL =
    "(n.para_usuario_id = ? OR (n.para_usuario_id IS NULL AND (n.para_perfil IS NULL OR n.para_perfil = ?)))" +
    " AND (n.de_usuario_id IS NULL OR n.de_usuario_id <> ?) AND n.criada_em >= LOCALTIMESTAMP - INTERVAL '60 days'" +
    // Os avisos "Nova versão" (com as novidades) são do PC e do telemóvel: a web atualiza-se sozinha, não os mostra
    " AND COALESCE(n.chave, '') NOT LIKE 'versao-nova:%'";

  async function listarNotificacoes(usuarioId, perfil) {
    try {
      return (await DB.consultar(
        "SELECT n.id, n.tipo, n.titulo, n.mensagem, COALESCE(n.de_nome,'') AS de_nome, n.criada_em, " +
        "(l.usuario_id IS NOT NULL)::text AS lida FROM notificacoes n " +
        "LEFT JOIN notificacoes_lidas l ON l.notificacao_id = n.id AND l.usuario_id = ? " +
        "WHERE " + VISIVEL + " AND NOT COALESCE(l.removida, FALSE) ORDER BY n.criada_em DESC, n.id DESC LIMIT 60",
        [usuarioId, usuarioId, perfil, usuarioId]))
        .map((r) => ({ id: Number(r.id), titulo: r.titulo, mensagem: r.mensagem, autor: r.de_nome, data: r.criada_em, tipo: r.tipo,
          lida: r.lida === "true" || r.lida === "t" }));
    } catch (e) { return []; }
  }

  // O número vermelho do sino
  async function contarNaoLidas(usuarioId, perfil) {
    try {
      const r = await DB.consultar("SELECT COUNT(*) AS n FROM notificacoes n WHERE " + VISIVEL +
        " AND NOT EXISTS (SELECT 1 FROM notificacoes_lidas l WHERE l.notificacao_id = n.id AND l.usuario_id = ?)",
        [usuarioId, perfil, usuarioId, usuarioId]);
      return Number(r[0].n);
    } catch (e) { return 0; }
  }

  async function marcarLidas(usuarioId, ids) {
    if (!ids.length) return;
    await DB.executar("INSERT INTO notificacoes_lidas (notificacao_id, usuario_id) SELECT unnest(?::int[]), ? ON CONFLICT DO NOTHING",
      ["{" + ids.join(",") + "}", usuarioId]);
  }

  async function removerNotificacao(usuarioId, id) {
    await DB.executar("INSERT INTO notificacoes_lidas (notificacao_id, usuario_id, removida) VALUES (?, ?, TRUE) " +
      "ON CONFLICT (notificacao_id, usuario_id) DO UPDATE SET removida = TRUE", [id, usuarioId]);
  }

  // Apagar várias de uma vez (só para esta pessoa: os outros continuam a vê-las)
  async function removerNotificacoes(usuarioId, ids) {
    if (!ids.length) return;
    await DB.executar("INSERT INTO notificacoes_lidas (notificacao_id, usuario_id, removida) SELECT unnest(?::int[]), ?, TRUE " +
      "ON CONFLICT (notificacao_id, usuario_id) DO UPDATE SET removida = TRUE", ["{" + ids.join(",") + "}", usuarioId]);
  }

  // ---------- Recados (sino): Administrador → agentes (todos ou um) · Agente → Administração ----------
  // O mesmo formato do Kubatsira para Windows (NotificacaoController.EnviarRecado): tipo RECADO, máx. 500 caracteres.
  async function enviarRecado(texto, paraUsuarioId, u) {
    if (!u || !u.id) return { ok: false, msg: "Não foi possível identificar a sua conta. Termine a sessão e entre de novo." };
    texto = (texto || "").trim();
    if (!texto) return { ok: false, msg: "Escreva o recado antes de enviar." };
    if (texto.length > 500) return { ok: false, msg: "O recado pode ter no máximo 500 caracteres." };
    const admin = u.perfil === "ADMIN", nome = nomeSessao();
    await DB.executar("INSERT INTO notificacoes (tipo, titulo, mensagem, de_usuario_id, de_nome, para_perfil, para_usuario_id, criada_em) " +
      "VALUES ('RECADO', ?, ?, ?, ?, ?, ?, ?::timestamp)",
      [("Recado de " + nome).slice(0, 150), texto, u.id, nome, admin ? (paraUsuarioId ? null : "AGENTE") : "ADMIN",
        admin && paraUsuarioId ? paraUsuarioId : null, Regras.agoraLocal()]);
    return { ok: true, msg: "Recado enviado!" };
  }
  async function recadosEnviados(usuarioId) {
    try {
      return (await DB.consultar(
        "SELECT n.id, n.titulo, n.mensagem, n.criada_em, " +
        "(CASE WHEN n.para_usuario_id IS NOT NULL THEN COALESCE(NULLIF(d.nome_exibicao, ''), d.telefone, '') " +
        "      WHEN n.para_perfil = 'AGENTE' THEN 'Todos os agentes' WHEN n.para_perfil = 'ADMIN' THEN 'Administração' ELSE 'Todos' END) AS destino " +
        "FROM notificacoes n LEFT JOIN usuarios d ON d.id = n.para_usuario_id " +
        "WHERE n.tipo = 'RECADO' AND n.de_usuario_id = ? AND n.criada_em >= CURRENT_TIMESTAMP - INTERVAL '60 days' " +
        "ORDER BY n.criada_em DESC LIMIT 30", [usuarioId]))
        .map((r) => ({ id: Number(r.id), titulo: r.titulo, mensagem: r.mensagem, data: r.criada_em, destino: r.destino, tipo: "RECADO", lida: true }));
    } catch (e) { return []; }
  }
  async function apagarRecado(id, autorId) {
    const r = await DB.executar("DELETE FROM notificacoes WHERE id = ? AND tipo = 'RECADO' AND de_usuario_id = ?", [id, autorId]);
    return r.afetadas === 1 ? { ok: true, msg: "Recado apagado." } : { ok: false, msg: "Só pode apagar os recados que escreveu." };
  }

  // ---------- Configurações do sistema (iguais no Android e no computador) ----------
  async function configLer(chave) {
    try {
      const r = await DB.consultar("SELECT valor FROM configuracoes_sistema WHERE chave = ?", [chave]);
      return r.length ? r[0].valor : null;
    } catch (e) { return null; }
  }
  async function configGravar(chave, valor) {
    await DB.executar("INSERT INTO configuracoes_sistema (chave, valor) VALUES (?, ?) " +
      "ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor", [chave, valor]);
  }
  const sinoAtivo = async () => (await configLer("sino_ativo")) !== "0";
  const smsAutomaticoAtivo = async () => (await configLer("sms_automatico")) === "1";
  async function definirSmsAutomatico(ativo) {
    await configGravar("sms_automatico", ativo ? "1" : "0");
    if (ativo) await configGravar("sms_automatico_desde", Regras.agoraLocal());
  }

  // ---------- Licença do sistema (a MESMA do computador e da app: tabela licenca_sistema) ----------
  const PLANOS = [
    { codigo: "MENSAL", nome: "Mensal", dias: 30, preco: 3500 },
    { codigo: "TRIMESTRAL", nome: "Trimestral", dias: 90, preco: 3 * 3500 },
    { codigo: "ANUAL", nome: "Anual", dias: 365, preco: 12 * 3500 },
  ];
  const METODOS = ["M-Pesa", "e-Mola", "mKesh", "Transferência bancária"];
  const DIAS_AVISO = 10;

  async function licencaEstado() {
    let r;
    try {
      r = await DB.consultar("SELECT data_expiracao, COALESCE(plano, CASE WHEN pago THEN 'PAGO' ELSE 'EXPERIENCIA' END) AS plano " +
        "FROM licenca_sistema ORDER BY id DESC LIMIT 1", []);
    } catch (e) {
      r = await DB.consultar("SELECT data_expiracao, CASE WHEN pago THEN 'PAGO' ELSE 'EXPERIENCIA' END AS plano FROM licenca_sistema ORDER BY id DESC LIMIT 1", []);
    }
    const hoje = Regras.hojeISO();
    const expiracao = r.length && r[0].data_expiracao ? Regras.dataBase(r[0].data_expiracao) : Regras.somaDias(hoje, -1);
    const plano = r.length ? r[0].plano : "?";
    const diasRestantes = Regras.diasEntre(hoje, expiracao);
    const pl = PLANOS.find((p) => p.codigo === plano);
    return {
      expiracao, plano, diasRestantes,
      expirada: diasRestantes < 0,
      aExpirar: diasRestantes >= 0 && diasRestantes <= DIAS_AVISO,
      nomePlano: plano === "EXPERIENCIA" ? "Experiência (30 dias)" : pl ? pl.nome : plano,
    };
  }
  // Nova validade se o plano for pago hoje: soma à expiração atual (ou a ontem, se já expirou)
  function licencaNovaExpiracao(estado, plano) {
    const base = estado.expirada ? Regras.somaDias(Regras.hojeISO(), -1) : estado.expiracao;
    return Regras.somaDias(base, plano.dias);
  }
  async function licencaHistorico() {
    try {
      return (await DB.consultar("SELECT data, plano, dias, valor, metodo, referencia, conta, pago_por, nova_expiracao FROM licenca_pagamentos ORDER BY id DESC", []))
        .map((r) => { const pl = PLANOS.find((p) => p.codigo === r.plano);
          return { data: r.data, plano: pl ? pl.nome : r.plano, dias: Number(r.dias), valor: Number(r.valor), metodo: r.metodo,
            referencia: r.referencia, conta: r.conta, pagoPor: r.pago_por, novaExpiracao: Regras.dataBase(r.nova_expiracao) }; });
    } catch (e) { return []; }
  }
  async function licencaPagar(codigoPlano, metodo, referencia, conta, registarNoCaixa, administrador) {
    const p = PLANOS.find((x) => x.codigo === codigoPlano);
    if (!p) return { ok: false, msg: "Escolha o plano da licença." };
    if (!metodo) return { ok: false, msg: "Escolha o método de pagamento." };
    const ref = (referencia || "").trim().toUpperCase().replace(/ /g, "");
    if (!/^[A-Z0-9]{6,20}$/.test(ref))
      return { ok: false, msg: "Indique a referência da transação (6 a 20 letras ou números, como aparece na mensagem de confirmação)." };
    const numero = (conta || "").trim();
    if (!numero) return { ok: false, msg: "Indique o número ou a conta de onde saiu o pagamento." };
    const antes = await licencaEstado();
    const nova = licencaNovaExpiracao(antes, p);
    if ((await DB.consultar("SELECT 1 FROM licenca_pagamentos WHERE referencia = ?", [ref])).length)
      return { ok: false, msg: "Esta referência de pagamento já foi usada. Confirme o código da transação." };
    const pagamento = "INSERT INTO licenca_pagamentos (plano, dias, valor, metodo, referencia, conta, pago_por, expiracao_anterior, nova_expiracao, caixa_id) ";
    const valores = [p.codigo, p.dias, p.preco, metodo, ref, numero, administrador, antes.expiracao, nova];
    const comandos = [];
    if (registarNoCaixa) {
      comandos.push({ sql: "WITH despesa AS (INSERT INTO caixa (tipo, valor, justificativa, categoria, registado_por, data_movimento) " +
        "VALUES ('SAIDA', ?::numeric, ?, 'LICENCA', ?, ?::timestamp) RETURNING id) " + pagamento +
        "SELECT ?, ?::int, ?::numeric, ?, ?, ?, ?, ?::date, ?::date, despesa.id FROM despesa",
        params: [p.preco, "Pagamento da licença Kubatsira (" + p.nome + ") - " + metodo + " " + ref, administrador, Regras.agoraLocal(), ...valores] });
    } else {
      comandos.push({ sql: pagamento + "VALUES (?, ?::int, ?::numeric, ?, ?, ?, ?, ?::date, ?::date, NULL)", params: valores });
    }
    comandos.push({ sql: "UPDATE licenca_sistema SET data_expiracao = ?::timestamp, pago = TRUE, plano = ? WHERE id = (SELECT MAX(id) FROM licenca_sistema)",
      params: [nova + " 23:59:59", p.codigo] });
    await DB.lote(comandos);
    return { ok: true, msg: "Licença paga! Válida até " + Regras.data(nova) + "." +
      (registarNoCaixa ? "\nO pagamento de " + Regras.mt(p.preco) + " foi registado como despesa no caixa." : "") };
  }

  // ---------- Poupança de Clientes ----------
  async function poupancaSaldos(soComSaldo) {
    const rows = await DB.consultar(
      "SELECT c.id, c.nome, COALESCE(u.telefone,'') AS telefone, " +
      "COALESCE(SUM(p.valor) FILTER (WHERE p.tipo='DEPOSITO'),0) AS depositado, " +
      "COALESCE(SUM(p.valor) FILTER (WHERE p.tipo<>'DEPOSITO'),0) AS usado, " +
      "COALESCE(SUM(CASE WHEN p.tipo='DEPOSITO' THEN p.valor ELSE -p.valor END),0) AS saldo, " +
      "MAX(p.data_movimento) AS ultimo " +
      "FROM poupanca_clientes p JOIN clientes c ON c.id=p.cliente_id LEFT JOIN usuarios u ON u.id=c.usuario_id " +
      "GROUP BY c.id, c.nome, u.telefone " +
      (soComSaldo ? "HAVING COALESCE(SUM(CASE WHEN p.tipo='DEPOSITO' THEN p.valor ELSE -p.valor END),0) > 0.005 " : "") +
      "ORDER BY saldo DESC, c.nome", []);
    return rows.map((r) => ({ clienteId: Number(r.id), nome: r.nome, telefone: r.telefone,
      depositado: Number(r.depositado), usado: Number(r.usado), saldo: Number(r.saldo), ultimo: r.ultimo }));
  }

  // Depósitos e usos de cada cliente num período (pela data do movimento)
  async function poupancaNoPeriodo(deISO, ateISO) {
    const rows = await DB.consultar(
      "SELECT cliente_id, COALESCE(SUM(valor) FILTER (WHERE tipo='DEPOSITO'),0) AS dep, " +
      "COALESCE(SUM(valor) FILTER (WHERE tipo<>'DEPOSITO'),0) AS uso, COUNT(*) AS n " +
      "FROM poupanca_clientes WHERE data_movimento::date BETWEEN ?::date AND ?::date GROUP BY cliente_id",
      [deISO || "1900-01-01", ateISO || "2999-12-31"]);
    const m = new Map();
    rows.forEach((r) => m.set(Number(r.cliente_id), { depositado: Number(r.dep), usado: Number(r.uso), movimentos: Number(r.n) }));
    return m;
  }

  async function poupancaMovimentos(clienteId) {
    return (await DB.consultar(
      "SELECT id, tipo, valor, data_movimento, COALESCE(descricao,'') AS descricao, COALESCE(registado_por,'') AS registado_por " +
      "FROM poupanca_clientes WHERE cliente_id=? ORDER BY data_movimento DESC, id DESC", [clienteId]))
      .map((r) => ({ id: Number(r.id), tipo: r.tipo, valor: Number(r.valor), data: r.data_movimento, descricao: r.descricao, registadoPor: r.registado_por }));
  }

  // Apagar um movimento da poupança (corrige só o cofre: o caixa e as prestações ficam como estão).
  // Não deixa o saldo do cliente ficar negativo.
  async function poupancaApagarMovimento(id, clienteId) {
    const r = await DB.executar(
      "DELETE FROM poupanca_clientes WHERE id=? AND cliente_id=? AND " +
      "(SELECT COALESCE(SUM(CASE WHEN tipo='DEPOSITO' THEN valor ELSE -valor END),0) FROM poupanca_clientes WHERE cliente_id=? AND id<>?) >= -0.005",
      [id, clienteId, clienteId, id]);
    DB.limparCache();
    return r.afetadas === 1 ? { ok: true, msg: "Movimento apagado. O saldo do cofre foi atualizado." }
      : { ok: false, msg: "Não foi possível apagar: o saldo do cliente ficaria negativo (apague primeiro o uso correspondente)." };
  }

  // Levantar dinheiro da poupança: o cliente leva "valor" (null = todo o saldo, ou seja, esvaziar o cofre).
  // Fica um "USO" na poupança e uma SAÍDA no caixa (o dinheiro sai), ligados por origem_caixa_id.
  async function poupancaLevantar(clienteId, nome, valor, quem, nota) {
    const saldo = await poupancaSaldo(clienteId);
    if (saldo <= 0.005) return { ok: false, msg: "O cofre deste cliente está vazio." };
    const tudo = valor == null;
    valor = tudo ? saldo : Regras.arredondar(Number(valor) || 0);
    if (!(valor > 0)) return { ok: false, msg: "Indique um valor maior que zero." };
    if (valor > saldo + 0.005) return { ok: false, msg: "O valor é maior que o saldo do cofre (" + Regras.mt(saldo) + ")." };
    nota = (nota || "").trim().slice(0, 200);
    const desc = (tudo || valor + 0.005 >= saldo ? "Levantamento de todo o saldo (cofre esvaziado)" : "Levantamento de dinheiro") + (nota ? " - " + nota : "");
    const agora = Regras.agoraLocal();   // hora de Moçambique (o relógio da Neon está em UTC)
    await DB.lote([
      { sql: "INSERT INTO caixa (tipo, valor, justificativa, categoria, registado_por, data_movimento) VALUES ('SAIDA', ?, ?, 'POUPANCA', ?, ?::timestamp)",
        params: [valor, "Levantamento da poupança - Cliente: " + nome + (nota ? " (" + nota + ")" : ""), quem, agora] },
      { sql: "INSERT INTO poupanca_clientes (cliente_id, tipo, valor, descricao, registado_por, origem_caixa_id, data_movimento) " +
             "VALUES (?, 'USO', ?, ?, ?, currval(pg_get_serial_sequence('caixa','id')), ?::timestamp)",
        params: [clienteId, valor, desc, quem, agora] },
    ]);
    DB.limparCache();
    const resta = Regras.arredondar(saldo - valor);
    return { ok: true, valor, resta,
      msg: "Levantamento de " + Regras.mt(valor) + " registado (saída no caixa). " + (resta > 0.005 ? "Fica no cofre: " + Regras.mt(resta) + "." : "O cofre ficou vazio.") };
  }

  // ---------- Lixeira: lançamentos do caixa ----------
  async function lixoCaixaListar() {
    return (await DB.consultar(
      "SELECT id, caixa_id, tipo, valor, justificativa, categoria, data_movimento, eliminado_por, eliminado_em, " +
      "COALESCE(pagamento_anulado, FALSE)::text AS anulado FROM caixa_eliminados ORDER BY id DESC", []))
      .map((r) => ({ id: Number(r.id), caixaId: Number(r.caixa_id), tipo: r.tipo, valor: Number(r.valor),
        justificativa: r.justificativa, categoria: r.categoria, data: r.data_movimento,
        eliminadoPor: r.eliminado_por, eliminadoEm: r.eliminado_em, anulado: r.anulado === "true" || r.anulado === "t" }));
  }

  async function lixoCaixaRestaurar(idLixo, anulado) {
    if (anulado) return { ok: false, msg: "Ao apagar este lançamento, o seu efeito foi desfeito (prestações, poupança ou empréstimo), por isso não volta ao caixa. Registe-o de novo no cliente certo." };
    await DB.lote([
      { sql: "INSERT INTO caixa (id, tipo, valor, justificativa, categoria, emprestimo_id, data_movimento, registado_por) " +
             "SELECT caixa_id, tipo, valor, justificativa, categoria, emprestimo_id, data_movimento, registado_por FROM caixa_eliminados WHERE id=?", params: [idLixo] },
      { sql: "DELETE FROM caixa_eliminados WHERE id=?", params: [idLixo] },
    ]);
    return { ok: true, msg: "Lançamento restaurado. O saldo foi atualizado." };
  }

  // ---- Anular, a partir do lixo, um pagamento de prestação que ainda conta nas prestações ----
  // A regra está na função da base kub_anular_pagamento (a mesma do PC e do Android): com FALSE só descreve
  // o que vai mudar; com TRUE faz a anulação (as prestações voltam a ficar como antes do pagamento).
  const PAG_ANTIGO = /^Pagamento (P[0-9]+ |de Prestação|da [0-9]+ª|das prestações)/;
  function ehPagamento(tipo, categoria, justificativa) {
    return tipo === "ENTRADA" && (categoria === "PRESTACAO" || (!categoria && !!justificativa && PAG_ANTIGO.test(justificativa)));
  }
  async function lancamentoDoLixo(idLixo) {
    const r = (await DB.consultar("SELECT caixa_id, tipo, categoria, valor, emprestimo_id, prestacao_numero, justificativa, " +
      "COALESCE(pagamento_anulado, FALSE)::text AS anulado FROM caixa_eliminados WHERE id=?", [idLixo]))[0];
    if (!r) return null;
    let emp = Number(r.emprestimo_id) > 0 ? Number(r.emprestimo_id) : null;
    if (!emp) { const m = /#([0-9]{1,9})/.exec(r.justificativa || ""); emp = m ? Number(m[1]) : null; }
    return { caixaId: Number(r.caixa_id), tipo: r.tipo, categoria: r.categoria || "", valor: Number(r.valor), emprestimoId: emp,
      numeros: r.prestacao_numero, justificativa: r.justificativa || "", anulado: r.anulado === "true" || r.anulado === "t" };
  }
  // null = não é um pagamento; "ERRO: …" = não se pode anular; outro texto = as prestações que mudam
  async function lixoPreverAnulacao(idLixo) {
    const l = await lancamentoDoLixo(idLixo);
    if (!l || !ehPagamento(l.tipo, l.categoria, l.justificativa)) return null;
    if (l.anulado) return "ERRO: Este pagamento já foi anulado.";
    try {
      const r = await DB.consultar("SELECT kub_anular_pagamento(?::int, ?::int, ?::text, ?::numeric, ?::text, FALSE, '') AS r",
        [l.caixaId, l.emprestimoId, l.numeros, l.valor, l.justificativa]);
      return r[0] ? r[0].r : "ERRO: sem resposta da base de dados.";
    } catch (e) { return "ERRO: " + e.message; }
  }
  async function lixoAnularPagamento(idLixo) {
    const l = await lancamentoDoLixo(idLixo);
    if (!l) return { ok: false, msg: "O lançamento já não está no lixo." };
    if (!ehPagamento(l.tipo, l.categoria, l.justificativa)) return { ok: false, msg: "Este lançamento não é um pagamento de prestação." };
    if (l.anulado) return { ok: false, msg: "Este pagamento já foi anulado." };
    const prev = await lixoPreverAnulacao(idLixo);
    if (prev && prev.startsWith("ERRO:")) return { ok: false, msg: prev.substring(5).trim() };
    await DB.lote([
      { sql: "SELECT kub_anular_pagamento(?::int, ?::int, ?::text, ?::numeric, ?::text, TRUE, ?::text)",
        params: [l.caixaId, l.emprestimoId, l.numeros, l.valor, l.justificativa, nomeSessao()] },
      { sql: "UPDATE caixa_eliminados SET pagamento_anulado = TRUE WHERE id=?", params: [idLixo] },
    ]);
    return { ok: true, msg: "Pagamento anulado nas prestações.\n\n" + String(prev || "").trim() };
  }

  async function lixoCaixaEliminar(idLixo) {
    const r = await DB.executar("DELETE FROM caixa_eliminados WHERE id=?", [idLixo]);
    return r.afetadas >= 1 ? { ok: true, msg: "Lançamento eliminado de vez." } : { ok: false, msg: "Já não existe." };
  }

  async function lixoCaixaEsvaziar() {
    const r = await DB.executar("DELETE FROM caixa_eliminados", []);
    return { ok: true, msg: r.afetadas + " lançamento(s) eliminado(s) de vez." };
  }

  // ---------- Classificação automática dos clientes ----------
  // Pela forma como pagam, de 5 em 5 dias (data em configuracoes_sistema 'classificacao_em'). O SQL é o mesmo
  // do PC (DAO/ClassificacaoDAO.cs) e do Android: quem abrir o sistema primeiro classifica todos.
  // Pontos por prestação vencida: a tempo 100; 1-3 dias de atraso 70; 4-7 dias 40; mais 10; por pagar 0.
  // NOVO (sem prestações vencidas) · EXCELENTE (>= 85 e nada em atraso) · BOM (>= 65, atraso até 7 dias)
  // · REGULAR (>= 40, atraso até 30 dias) · MAU PAGADOR (o resto).
  const SQL_CLASSIFICAR = [
    "WITH marca AS (",
    "  INSERT INTO configuracoes_sistema (chave, valor) VALUES ('classificacao_em', '{HOJE}')",
    "  ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor",
    "   WHERE {FORCAR} OR configuracoes_sistema.valor IS NULL OR configuracoes_sistema.valor !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'",
    "      OR configuracoes_sistema.valor::date <= DATE '{HOJE}' - 5",
    "  RETURNING 1",
    "), pr AS (",
    "  SELECT e.cliente_id,",
    "    CASE WHEN p.status = 'PAGO' THEN",
    "           CASE WHEN COALESCE(p.data_pagamento, p.data_vencimento) <= p.data_vencimento THEN 100",
    "                WHEN p.data_pagamento - p.data_vencimento <= 3 THEN 70",
    "                WHEN p.data_pagamento - p.data_vencimento <= 7 THEN 40",
    "                ELSE 10 END",
    "         ELSE 0 END AS pontos,",
    "    CASE WHEN p.status <> 'PAGO' THEN DATE '{HOJE}' - p.data_vencimento ELSE 0 END AS atraso",
    "  FROM prestacoes p JOIN emprestimos e ON e.id = p.emprestimo_id",
    "  WHERE e.status IN ('APROVADO', 'PAGO') AND (p.status = 'PAGO' OR p.data_vencimento < DATE '{HOJE}')",
    "), st AS (",
    "  SELECT c.id,",
    "    CASE WHEN COUNT(pr.pontos) = 0 THEN 'NOVO'",
    "         WHEN AVG(pr.pontos) >= 85 AND COALESCE(MAX(pr.atraso), 0) = 0 THEN 'EXCELENTE'",
    "         WHEN AVG(pr.pontos) >= 65 AND COALESCE(MAX(pr.atraso), 0) <= 7 THEN 'BOM'",
    "         WHEN AVG(pr.pontos) >= 40 AND COALESCE(MAX(pr.atraso), 0) <= 30 THEN 'REGULAR'",
    "         ELSE 'MAU PAGADOR' END AS classe",
    "  FROM clientes c LEFT JOIN pr ON pr.cliente_id = c.id",
    "  GROUP BY c.id",
    ")",
    "UPDATE clientes c SET classificacao = st.classe",
    "FROM st",
    "WHERE st.id = c.id AND EXISTS (SELECT 1 FROM marca) AND c.classificacao IS DISTINCT FROM st.classe",
  ].join(String.fromCharCode(10));

  async function classificarClientes(forcar) {
    try {
      const sql = SQL_CLASSIFICAR.split("{HOJE}").join(Regras.hojeISO()).split("{FORCAR}").join(forcar ? "TRUE" : "FALSE");
      const r = await DB.executar(sql, []);
      return r && r.afetadas != null ? Number(r.afetadas) : 0;
    } catch (e) { return -1; }
  }

  // ---------- Lixeira: pedidos rejeitados ----------
  async function rejeitadosListar() {
    return (await DB.consultar(
      "SELECT e.id, e.cliente_id, c.nome, u.telefone, e.valor_solicitado, e.taxa_assistencia, e.valor_total, " +
      "e.tipo_pagamento, e.data_solicitacao, e.data_aprovacao, e.bens_garantia, e.status, e.criado_por, e.rejeitado_em, e.processado_por " +
      "FROM emprestimos e JOIN clientes c ON c.id=e.cliente_id JOIN usuarios u ON u.id=c.usuario_id " +
      "WHERE e.status='REJEITADO' ORDER BY e.rejeitado_em DESC NULLS LAST, e.id DESC", []))
      .map((r) => { const e = lerEmp(r); e.rejeitadoEm = r.rejeitado_em; e.rejeitadoPor = r.processado_por; return e; });
  }

  async function rejeitadoRestaurar(id, clienteId) {
    const pend = await DB.consultar("SELECT id FROM emprestimos WHERE cliente_id=? AND status='PENDENTE' LIMIT 1", [clienteId]);
    if (pend.length) return { ok: false, msg: "Este cliente já tem outro pedido pendente (nº " + pend[0].id + ")." };
    const r = await DB.executar("UPDATE emprestimos SET status='PENDENTE', rejeitado_em=NULL, processado_por=NULL WHERE id=? AND status='REJEITADO'", [id]);
    return r.afetadas === 1 ? { ok: true, msg: "Pedido nº " + id + " restaurado: voltou a Aprovar pedidos." } : { ok: false, msg: "Não foi possível restaurar." };
  }

  async function rejeitadoEliminar(id) {
    const r = await DB.executar(
      "DELETE FROM emprestimos WHERE id=? AND status='REJEITADO' " +
      "AND NOT EXISTS (SELECT 1 FROM prestacoes WHERE emprestimo_id=?) AND NOT EXISTS (SELECT 1 FROM caixa WHERE emprestimo_id=?)", [id, id, id]);
    return r.afetadas === 1 ? { ok: true, msg: "Pedido nº " + id + " eliminado de vez." } : { ok: false, msg: "Não foi possível eliminar este pedido." };
  }

  // Esvaziar os pedidos rejeitados (as mesmas proteções do eliminar um a um: sem prestações nem caixa ligados)
  async function rejeitadosEsvaziar() {
    const r = await DB.executar(
      "DELETE FROM emprestimos e WHERE e.status='REJEITADO' " +
      "AND NOT EXISTS (SELECT 1 FROM prestacoes p WHERE p.emprestimo_id=e.id) AND NOT EXISTS (SELECT 1 FROM caixa x WHERE x.emprestimo_id=e.id)", []);
    return { ok: true, msg: r.afetadas === 0 ? "Não havia pedidos para eliminar." : r.afetadas + " pedido(s) rejeitado(s) eliminado(s) de vez." };
  }

  // ---------- Acessos (registo de entradas) ----------
  // Registos entre duas datas (inclusive), mais recentes primeiro (RegistoAcessoDao.listar)
  async function acessosListar(deISO, ateISO) {
    const hoje = Regras.hojeISO();
    return (await DB.consultar(
      "SELECT id, to_char(data_hora, 'YYYY-MM-DD HH24:MI:SS') AS data_hora, COALESCE(utilizador,'') AS utilizador, COALESCE(perfil,'') AS perfil, evento, " +
      "COALESCE(dispositivo,'') AS dispositivo, COALESCE(aparelho,'') AS aparelho, COALESCE(detalhe,'') AS detalhe " +
      "FROM registo_acessos WHERE data_hora >= ?::date AND data_hora < ?::date + 1 ORDER BY data_hora DESC, id DESC LIMIT 2000",
      [deISO || Regras.somaDias(hoje, -6), ateISO || hoje]))
      .map((r) => ({ id: Number(r.id), dataHora: r.data_hora, utilizador: r.utilizador, perfil: r.perfil,
        evento: r.evento, dispositivo: r.dispositivo, aparelho: r.aparelho, detalhe: r.detalhe }));
  }
  // Apaga todos (antesDe = null) ou só os anteriores a esse dia; fica um registo a dizer quem limpou
  async function acessosApagar(antesDeISO, quem) {
    const r = await DB.consultar("WITH apagados AS (DELETE FROM registo_acessos" + (antesDeISO ? " WHERE data_hora < ?::date" : "") +
      " RETURNING 1) SELECT COUNT(*) AS n FROM apagados", antesDeISO ? [antesDeISO] : []);
    const n = Number(r[0].n);
    await registarAcesso("REGISTOS_LIMPOS", quem.utilizador, quem.id, quem.perfil,
      antesDeISO ? "Apagou " + n + " registo(s) anteriores a " + Regras.data(antesDeISO) : "Esvaziou o registo de acessos (" + n + " registo(s) apagados)");
    return n;
  }

  // Entradas de um dia, uma a uma (para a IA responder "quanto entrou hoje / quem pagou")
  async function movimentosDoDia(diaISO) {
    return (await DB.consultar(
      "SELECT id, tipo, valor, COALESCE(justificativa,'') AS justificativa, COALESCE(categoria,'') AS categoria, " +
      "to_char(data_movimento::timestamp,'HH24:MI') AS hora, COALESCE(registado_por,'') AS registado_por FROM caixa " +
      "WHERE data_movimento::date = ?::date AND NOT COALESCE(oculto,false) ORDER BY data_movimento, id", [diaISO]))
      .map((m) => ({ id: Number(m.id), tipo: m.tipo, valor: Number(m.valor), justificativa: m.justificativa, categoria: m.categoria, hora: m.hora, registadoPor: m.registado_por }));
  }

  // ---------- Multa de uma prestação (remover / reduzir) ----------
  async function alterarMulta(prestacaoId, novaMulta, quem) {
    const rows = (await consultarPrest(SELECT_PREST + "WHERE p.id=?", [prestacaoId])).map(lerPrest);
    if (!rows.length) return { ok: false, msg: "A prestação já não existe." };
    const p = rows[0];
    if (p.estado === "PAGO") return { ok: false, msg: "Esta prestação já está paga." };
    const hoje = Regras.hojeISO();
    const atual = Regras.multaPrestacao(p, hoje);
    novaMulta = Regras.arredondar(novaMulta);
    if (!(novaMulta >= 0) || novaMulta > atual + 0.004)
      return { ok: false, msg: "A nova multa tem de estar entre 0 e " + Regras.mt(atual) + "." };
    const agora = Regras.agoraLocal();
    const ficaPaga = p.valorPago + 0.005 >= Regras.arredondar(p.valor + novaMulta);
    const comandos = [{
      sql: "UPDATE prestacoes SET multa_congelada=?, multa_original=?, multa_alterada_por=?, multa_alterada_em=?" +
           (ficaPaga ? ", status='PAGO', data_pagamento=COALESCE(data_pagamento, ?)" : "") + " WHERE id=?",
      params: ficaPaga ? [novaMulta, atual, quem, agora, hoje, prestacaoId] : [novaMulta, atual, quem, agora, prestacaoId],
    }];
    if (ficaPaga) comandos.push({
      sql: "UPDATE emprestimos SET status='PAGO' WHERE id=? AND status='APROVADO' AND NOT EXISTS (SELECT 1 FROM prestacoes WHERE emprestimo_id=? AND status<>'PAGO' AND id<>?)",
      params: [p.emprestimoId, p.emprestimoId, prestacaoId],
    });
    await DB.lote(comandos);
    let msg = novaMulta === 0 ? "Multa removida (era " + Regras.mt(atual) + ")." : "Multa reduzida de " + Regras.mt(atual) + " para " + Regras.mt(novaMulta) + ".";
    if (ficaPaga) msg += " Com o que o cliente já tinha pago, esta prestação ficou paga.";
    return { ok: true, msg };
  }

  // ---------- Repor multa (anular uma remoção/redução feita por engano) ----------
  async function reporMulta(prestacaoId) {
    const rows = (await consultarPrest(SELECT_PREST + "WHERE p.id=?", [prestacaoId])).map(lerPrest);
    if (!rows.length) return { ok: false, msg: "A prestação já não existe." };
    const p = rows[0];
    if (p.multaParadaEm && p.estado !== "PAGO")
      return { ok: false, msg: "A multa deste empréstimo está parada por acordo. Use \"Reativar o aumento da multa\"." };
    if (!p.multaAlteradaPor && p.multaCongelada == null)
      return { ok: false, msg: "Esta prestação não tem multa alterada para repor." };
    const hoje = Regras.hojeISO();
    // Repor = a multa volta a ser calculada ao vivo (2%/dia): multa_congelada = NULL
    const liveMulta = Regras.multa(p.valor, Math.max(0, Regras.diasAtraso(p.vencimento, hoje) - (p.diasParados || 0)));
    const continuaPaga = p.valorPago + 0.005 >= Regras.arredondar(p.valor + liveMulta);
    const comandos = [];
    if (p.estado === "PAGO" && !continuaPaga) {
      // Estava dada como paga só por causa da multa removida: reabre a prestação (e o empréstimo)
      comandos.push({ sql: "UPDATE prestacoes SET multa_congelada=NULL, multa_original=NULL, multa_alterada_por=NULL, multa_alterada_em=NULL, status='PENDENTE', data_pagamento=NULL WHERE id=?", params: [prestacaoId] });
      comandos.push({ sql: "UPDATE emprestimos SET status='APROVADO' WHERE id=? AND status='PAGO'", params: [p.emprestimoId] });
    } else {
      comandos.push({ sql: "UPDATE prestacoes SET multa_congelada=NULL, multa_original=NULL, multa_alterada_por=NULL, multa_alterada_em=NULL WHERE id=?", params: [prestacaoId] });
    }
    await DB.lote(comandos);
    return { ok: true, msg: "Multa reposta. Voltou a ser calculada normalmente (2% por dia de atraso). A alteração vale em todos os dispositivos." };
  }

  // ---------- Parar / reativar o aumento da multa de um empréstimo (acordo com o cliente) ----------
  // O mesmo SQL do PC e do Android. Parar: a multa de cada prestação por pagar fica no valor de hoje.
  // Reativar: volta a crescer 2%/dia a partir do valor parado (os dias parados vão para multa_dias_parados).
  async function pararMulta(emprestimoId, quem) {
    await garantirColunasMulta();
    const r = await DB.consultar(
      "UPDATE prestacoes p SET " +
      "multa_congelada = ROUND(p.valor_esperado * 0.02 * GREATEST(0, (?::date - p.data_vencimento) - COALESCE(p.multa_dias_parados, 0)), 2), " +
      "multa_parada_em = ?::timestamp, multa_parada_por = ? " +
      "WHERE p.emprestimo_id = ?::int AND p.status <> 'PAGO' AND p.multa_congelada IS NULL RETURNING p.id",
      [Regras.hojeISO(), Regras.agoraLocal(), quem || "", emprestimoId]);
    DB.limparCache && DB.limparCache();
    if (!r.length) return { ok: false, msg: "Não há multa a crescer neste empréstimo (já está parada, fixada ou paga)." };
    return { ok: true, msg: "Multa parada em " + r.length + " prestação(ões). Deixa de aumentar até ser reativada. Vale em todos os dispositivos." };
  }

  async function reativarMulta(emprestimoId) {
    await garantirColunasMulta();
    const r = await DB.consultar(
      "UPDATE prestacoes p SET " +
      "multa_dias_parados = CASE WHEN COALESCE(p.valor_pago, 0) >= p.valor_esperado OR p.valor_esperado <= 0 " +
      "THEN COALESCE(p.multa_dias_parados, 0) " +
      "ELSE GREATEST(0, (?::date - p.data_vencimento) - COALESCE(p.multa_congelada, 0) / (p.valor_esperado * 0.02)) END, " +
      "multa_congelada = CASE WHEN COALESCE(p.valor_pago, 0) >= p.valor_esperado THEN p.multa_congelada ELSE NULL END, " +
      "multa_parada_em = NULL, multa_parada_por = NULL " +
      "WHERE p.emprestimo_id = ?::int AND p.status <> 'PAGO' AND p.multa_parada_em IS NOT NULL RETURNING p.id",
      [Regras.hojeISO(), emprestimoId]);
    DB.limparCache && DB.limparCache();
    if (!r.length) return { ok: false, msg: "A multa deste empréstimo não está parada." };
    return { ok: true, msg: "Multa reativada em " + r.length + " prestação(ões). Volta a aumentar 2% por dia a partir do valor em que parou." };
  }

  // ---------- Caixa: editar / ocultar / apagar ----------
  // Categorias livres (não ligadas a empréstimo/prestação): podem ser editadas e apagadas com segurança.
  const CAT_LIVRE = ["CAPITAL", "DESPESA", "AJUSTE", "LICENCA"];
  const ehLivre = (cat) => CAT_LIVRE.includes(cat);

  async function caixaEditar(id, tipo, valor, justificativa) {
    valor = Regras.arredondar(valor);
    if (tipo !== "ENTRADA" && tipo !== "SAIDA") return { ok: false, msg: "Tipo inválido." };
    if (!(valor > 0)) return { ok: false, msg: "Indique um valor válido." };
    if (!justificativa || justificativa.trim().length < 3) return { ok: false, msg: "Indique a descrição do movimento." };
    const agora = Regras.agoraLocal();
    const l = await lerLancamentoCaixa(id);
    if (!l) return { ok: false, msg: "O lançamento já não existe." };
    const mudouValor = tipo !== l.tipo || Math.abs(valor - l.valor) > 0.005;
    const upd = { sql: "UPDATE caixa SET tipo=?, valor=?, justificativa=?, editado_em=?, editado_por=? WHERE id=?",
      params: [tipo, valor, justificativa.trim(), agora, nomeSessao(), id] };

    if (!ehLivre(l.categoria) && mudouValor) {
      // Desembolso: o empréstimo e as prestações passam a corresponder ao novo valor (kub_ajustar_desembolso, como no PC)
      if (ehDesembolso(l) && l.emprestimoId) {
        if (tipo !== "SAIDA") return { ok: false, msg: "Um desembolso é sempre uma saída." };
        const prev = await caixaPreverEditar(id, tipo, valor);
        if (prev && prev.startsWith("ERRO:")) return { ok: false, msg: "Nada foi alterado: " + prev.substring(5).trim() };
        const cmds = [upd];
        if (prev) cmds.push({ sql: "SELECT kub_ajustar_desembolso(?::int, ?::numeric, TRUE)", params: [l.emprestimoId, valor] });
        await DB.lote(cmds);
        DB.limparCache();
        return { ok: true, msg: prev ? "Lançamento alterado. O empréstimo e as prestações foram ajustados:\n\n" + prev : "Lançamento atualizado." };
      }
      return { ok: false, msg: "Este lançamento está ligado às prestações/poupança do cliente: aqui só se muda a descrição. " +
        "Para corrigir o valor, apague-o (as prestações e a poupança voltam a ficar como antes) e registe o valor certo." };
    }
    const r = await DB.executar(upd.sql, upd.params);
    DB.limparCache();
    return r.afetadas === 1 ? { ok: true, msg: "Lançamento atualizado." } : { ok: false, msg: "Não foi possível atualizar." };
  }

  // Num desembolso: o que acontece ao empréstimo com o novo valor. null = nada a ajustar; "ERRO: …" = não é possível.
  async function caixaPreverEditar(id, tipo, valor) {
    const l = await lerLancamentoCaixa(id);
    if (!l || !ehDesembolso(l) || !l.emprestimoId || tipo !== "SAIDA") return null;
    try {
      const r = (await DB.consultar("SELECT kub_ajustar_desembolso(?::int, ?::numeric, FALSE) AS r", [l.emprestimoId, Regras.arredondar(valor)]))[0];
      return r && r.r ? r.r : null;
    } catch (e) { return "ERRO: " + e.message; }
  }

  async function caixaOcultar(id, ocultar) {
    const agora = Regras.agoraLocal();
    await DB.executar("UPDATE caixa SET oculto=?, oculto_por=?, oculto_em=? WHERE id=?",
      [ocultar, ocultar ? nomeSessao() : null, ocultar ? agora : null, id]);
    return { ok: true, msg: ocultar ? "Lançamento ocultado (continua no saldo)." : "Lançamento visível outra vez." };
  }

  // ---- Apagar um lançamento do caixa, refletindo em tudo o que ele mexe (como no PC) ----
  // · Pagamento de prestação → o pagamento é anulado (kub_anular_pagamento): as prestações voltam a ficar como antes,
  //   o empréstimo volta a "em curso" e o excedente que foi para a poupança também sai.
  // · Depósito na poupança (excedente) → anula o pagamento de onde veio (tudo junto).
  // · Levantamento da poupança → o dinheiro volta ao cofre do cliente.
  // · Desembolso → o empréstimo é anulado (prestações apagadas), só se ainda não tiver pagamentos.
  // · Uso da poupança ao aprovar um crédito → não se apaga aqui (são dois lançamentos ligados às prestações).
  // · Os outros (capital, despesa, ajuste, licença) → só saem do caixa.
  // Fica sempre uma cópia no Lixo do Caixa; pagamento_anulado = TRUE quando o efeito foi desfeito (não se restaura).

  // Depósitos de excedente gravados por versões antigas do web: o elo ficava no próprio depósito (origem_caixa_id)
  // e não no pagamento. Corrige para o formato do PC: caixa_id = lançamento do depósito; origem_caixa_id = pagamento.
  const SQL_CORRIGIR_DEPOSITOS =
    "UPDATE poupanca_clientes p SET caixa_id = p.origem_caixa_id, origem_caixa_id = (SELECT MAX(c2.id) FROM caixa c2 " +
    "WHERE c2.emprestimo_id = p.emprestimo_id AND c2.categoria = 'PRESTACAO' AND c2.tipo = 'ENTRADA' AND c2.id < p.origem_caixa_id) " +
    "WHERE p.tipo = 'DEPOSITO' AND p.caixa_id IS NULL AND EXISTS (SELECT 1 FROM caixa c " +
    "WHERE c.id = p.origem_caixa_id AND c.categoria = 'POUPANCA' AND c.tipo = 'ENTRADA')";

  async function lerLancamentoCaixa(id) {
    const r = (await DB.consultar("SELECT id, tipo, categoria, valor, emprestimo_id, prestacao_numero, justificativa FROM caixa WHERE id=?", [id]))[0];
    if (!r) return null;
    let emp = Number(r.emprestimo_id) > 0 ? Number(r.emprestimo_id) : null;
    if (!emp) { const m = /#([0-9]{1,9})/.exec(r.justificativa || ""); emp = m ? Number(m[1]) : null; }
    return { id: Number(r.id), tipo: r.tipo, categoria: r.categoria || "", valor: Number(r.valor), emprestimoId: emp,
      numeros: r.prestacao_numero, justificativa: r.justificativa || "" };
  }
  const ehDesembolso = (l) => l.tipo === "SAIDA" && (l.categoria === "DESEMBOLSO" || (!l.categoria && /^Desembolso/i.test(l.justificativa)));
  const ehUsoNoCredito = (l) => /com a poupan[çc]a do cliente|^Uso da Poupan[çc]a/i.test(l.justificativa);

  // Decide o que apagar este lançamento faz. Devolve { erro } ou { tipo, alvo (lançamento a apagar), texto, ... }
  async function planoApagarCaixa(id) {
    await DB.executar(SQL_CORRIGIR_DEPOSITOS, []);
    let l = await lerLancamentoCaixa(id);
    if (!l) return { erro: "O lançamento já não existe." };

    if (l.categoria === "POUPANCA" && ehUsoNoCredito(l))
      return { erro: "Este movimento é o uso da poupança do cliente ao aprovar o empréstimo nº " + (l.emprestimoId || "?") +
        " (está ligado às prestações). Não pode ser apagado no caixa." };

    // Depósito do excedente → apaga-se o pagamento de onde veio
    if (l.categoria === "POUPANCA" && l.tipo === "ENTRADA") {
      const d = (await DB.consultar("SELECT id, origem_caixa_id, cliente_id, valor FROM poupanca_clientes WHERE caixa_id=? AND tipo='DEPOSITO' LIMIT 1", [l.id]))[0];
      if (d && Number(d.origem_caixa_id) > 0) {
        const pag = await lerLancamentoCaixa(Number(d.origem_caixa_id));
        if (pag) l = pag;
      } else if (d) {
        const saldo = Number((await DB.consultar("SELECT COALESCE(SUM(CASE WHEN tipo='DEPOSITO' THEN valor ELSE -valor END),0) AS s FROM poupanca_clientes WHERE cliente_id=?", [d.cliente_id]))[0].s);
        if (saldo + 0.005 < Number(d.valor)) return { erro: "Este depósito já foi usado da poupança do cliente. Não pode ser apagado." };
        return { tipo: "DEPOSITO", alvo: l, poupancaId: Number(d.id), texto: "O depósito também sai da poupança do cliente (menos " + Regras.mt(Number(d.valor)) + ")." };
      }
    }

    if (ehPagamento(l.tipo, l.categoria, l.justificativa)) {
      if (ehUsoNoCredito(l))
        return { erro: "Este pagamento foi feito com a poupança do cliente ao aprovar o crédito. Não pode ser apagado no caixa." };
      let prev;
      try {
        prev = (await DB.consultar("SELECT kub_anular_pagamento(?::int, ?::int, ?::text, ?::numeric, ?::text, FALSE, '') AS r",
          [l.id, l.emprestimoId, l.numeros, l.valor, l.justificativa]))[0];
        prev = prev ? prev.r : "ERRO: sem resposta da base de dados.";
      } catch (e) { prev = "ERRO: " + e.message; }
      if (String(prev).startsWith("ERRO:")) return { erro: String(prev).substring(5).trim() };
      return { tipo: "PAGAMENTO", alvo: l,
        texto: (l.id !== id ? "Este depósito veio do excedente de um pagamento: o pagamento todo (nº " + l.id + ", " + Regras.mt(l.valor) + ") é anulado.\n\n" : "") +
          "O pagamento é anulado no empréstimo nº " + l.emprestimoId + ":\n" + String(prev).trim() };
    }

    // Levantamento da poupança → o dinheiro volta ao cofre
    if (l.categoria === "POUPANCA" && l.tipo === "SAIDA") {
      const u = (await DB.consultar("SELECT id, valor FROM poupanca_clientes WHERE origem_caixa_id=? AND tipo='USO' LIMIT 1", [l.id]))[0];
      return { tipo: "LEVANTAMENTO", alvo: l, poupancaId: u ? Number(u.id) : null,
        texto: u ? "O levantamento é anulado: " + Regras.mt(Number(u.valor)) + " voltam à poupança do cliente." : "Só sai do caixa (não está ligado a nenhum cofre)." };
    }

    // Desembolso → anula o empréstimo, se ainda não tiver pagamentos
    if (ehDesembolso(l) && l.emprestimoId) {
      const e = (await DB.consultar(
        "SELECT e.id, (SELECT COALESCE(SUM(valor_pago),0) FROM prestacoes WHERE emprestimo_id=e.id) AS pago " +
        "FROM emprestimos e WHERE e.id=?", [l.emprestimoId]))[0];
      if (e) {
        if (Number(e.pago) > 0.005)
          return { erro: "O empréstimo nº " + l.emprestimoId + " já tem pagamentos registados. Apague primeiro os pagamentos (ficam anulados nas prestações) e depois o desembolso." };
        return { tipo: "DESEMBOLSO", alvo: l, emprestimoId: l.emprestimoId,
          texto: "O empréstimo nº " + l.emprestimoId + " é anulado: as suas prestações são apagadas e o empréstimo sai da lista." };
      }
    }
    return { tipo: "SIMPLES", alvo: l, texto: "" };
  }

  async function caixaPreverApagar(id) {
    try { return await planoApagarCaixa(id); } catch (e) { return { erro: e.message }; }
  }

  async function caixaApagar(id, quem) {
    const p = await planoApagarCaixa(id);
    if (p.erro) return { ok: false, msg: p.erro };
    const agora = Regras.agoraLocal();
    const l = p.alvo;
    const desfeito = p.tipo !== "SIMPLES";
    const cmds = [];
    if (p.tipo === "PAGAMENTO")
      cmds.push({ sql: "SELECT kub_anular_pagamento(?::int, ?::int, ?::text, ?::numeric, ?::text, TRUE, ?::text)",
        params: [l.id, l.emprestimoId, l.numeros, l.valor, l.justificativa, quem] });
    cmds.push({ sql: "INSERT INTO caixa_eliminados (caixa_id, tipo, valor, justificativa, categoria, emprestimo_id, prestacao_numero, data_movimento, registado_por, eliminado_por, eliminado_em, pagamento_anulado) " +
             "SELECT id, tipo, valor, justificativa, categoria, emprestimo_id, prestacao_numero, data_movimento, registado_por, ?, ?, ? FROM caixa WHERE id=?",
      params: [quem, agora, desfeito, l.id] });
    cmds.push({ sql: "DELETE FROM caixa WHERE id=?", params: [l.id] });
    if ((p.tipo === "DEPOSITO" || p.tipo === "LEVANTAMENTO") && p.poupancaId)
      cmds.push({ sql: "DELETE FROM poupanca_clientes WHERE id=?", params: [p.poupancaId] });
    if (p.tipo === "DESEMBOLSO") {
      cmds.push({ sql: "DELETE FROM pagamentos_aplicados WHERE prestacao_id IN (SELECT id FROM prestacoes WHERE emprestimo_id=?)", params: [p.emprestimoId] });
      cmds.push({ sql: "DELETE FROM prestacoes WHERE emprestimo_id=?", params: [p.emprestimoId] });
      cmds.push({ sql: "UPDATE caixa SET emprestimo_id=NULL WHERE emprestimo_id=?", params: [p.emprestimoId] });
      cmds.push({ sql: "UPDATE poupanca_clientes SET emprestimo_id=NULL WHERE emprestimo_id=?", params: [p.emprestimoId] });
      cmds.push({ sql: "DELETE FROM emprestimos WHERE id=?", params: [p.emprestimoId] });
    }
    try { await DB.lote(cmds); }
    catch (e) { return { ok: false, msg: "Nada foi apagado: " + e.message }; }
    DB.limparCache();
    const fim = "Lançamento nº " + l.id + " enviado para o Lixo do Caixa. O saldo foi atualizado.";
    return { ok: true, msg: p.texto ? fim + "\n\n" + p.texto : fim };
  }

  // Movimentos incluindo os ocultos (para gerir no caixa)
  async function movimentosCaixa(quantidade, incluirOcultos) {
    return (await DB.consultar(
      "SELECT id, tipo, valor, justificativa, categoria, data_movimento, registado_por, COALESCE(oculto,false)::text AS oculto " +
      "FROM caixa " + (incluirOcultos ? "" : "WHERE NOT oculto ") + "ORDER BY id DESC LIMIT ?", [quantidade || 60]))
      .map((r) => ({ id: Number(r.id), tipo: r.tipo, valor: Number(r.valor), justificativa: r.justificativa,
        categoria: r.categoria, dataMovimento: r.data_movimento, registadoPor: r.registado_por,
        oculto: r.oculto === "true" || r.oculto === "t", livre: ehLivre(r.categoria) }));
  }
  // Movimentos de um período (lista "Lançamentos" do Caixa, como no Android)
  async function movimentosPeriodo(deISO, ateISO, incluirOcultos) {
    return (await DB.consultar(
      "SELECT id, tipo, valor, justificativa, categoria, data_movimento, registado_por, COALESCE(oculto,false)::text AS oculto " +
      "FROM caixa WHERE data_movimento::date BETWEEN ?::date AND ?::date " + (incluirOcultos ? "" : "AND NOT oculto ") +
      "ORDER BY data_movimento DESC, id DESC", [deISO || "1900-01-01", ateISO || "2999-12-31"]))
      .map((r) => ({ id: Number(r.id), tipo: r.tipo, valor: Number(r.valor), justificativa: r.justificativa,
        categoria: r.categoria, dataMovimento: r.data_movimento, registadoPor: r.registado_por,
        oculto: r.oculto === "true" || r.oculto === "t", livre: ehLivre(r.categoria) }));
  }
  function nomeSessao() { return Dados._nome || "Sistema"; }

  // ---------- Alterar vencimento de uma prestação ----------
  async function alterarVencimento(prestacaoId, novaDataISO, nomeCliente, numero) {
    if (!novaDataISO) return { ok: false, msg: "Escolha uma data." };
    const r = await DB.executar("UPDATE prestacoes SET data_vencimento=? WHERE id=? AND status='PENDENTE'", [novaDataISO, prestacaoId]);
    return r.afetadas === 1
      ? { ok: true, msg: "A " + numero + "ª prestação de " + nomeCliente + " passou a vencer em " + Regras.data(novaDataISO) + "." }
      : { ok: false, msg: "Não foi possível alterar (a prestação pode já estar paga)." };
  }

  // ---------- Alterar data de desembolso de um empréstimo ----------
  async function alterarDataDesembolso(emp, novaDataISO, quem, moverPrestacoes) {
    if (emp.estado !== "APROVADO" && emp.estado !== "PAGO")
      return { ok: false, msg: "Só é possível alterar a data de desembolso de um empréstimo aprovado." };
    const hoje = Regras.hojeISO();
    if (Regras.diasEntre(hoje, novaDataISO) > 0) return { ok: false, msg: "A data de desembolso não pode ser depois de hoje." };
    if (novaDataISO === emp.dataAprovacao) return { ok: false, msg: "O desembolso já tem a data " + Regras.data(novaDataISO) + "." };
    const chk = (await DB.consultar(
      "SELECT COUNT(*) AS n, COUNT(reconciliado_em) AS rec FROM caixa WHERE emprestimo_id=? AND tipo='SAIDA'", [emp.id]))[0];
    if (Number(chk.n) === 0) return { ok: false, msg: "Não foi encontrado o desembolso deste empréstimo no caixa." };
    if (Number(chk.rec) > 0) return { ok: false, msg: "O desembolso já foi reconciliado, por isso a data não pode ser alterada." };

    const diff = emp.dataAprovacao ? Regras.diasEntre(emp.dataAprovacao, novaDataISO) : 0;
    const agora = Regras.agoraLocal();
    const comandos = [];
    if (emp.dataPedido && Regras.diasEntre(novaDataISO, emp.dataPedido) > 0)
      comandos.push({ sql: "UPDATE emprestimos SET data_aprovacao=?, data_solicitacao=? WHERE id=?", params: [novaDataISO, novaDataISO, emp.id] });
    else
      comandos.push({ sql: "UPDATE emprestimos SET data_aprovacao=? WHERE id=?", params: [novaDataISO, emp.id] });
    if (moverPrestacoes && diff !== 0)
      comandos.push({ sql: "UPDATE prestacoes SET data_vencimento = data_vencimento + ?::int WHERE emprestimo_id=?", params: [diff, emp.id] });
    comandos.push({
      sql: "UPDATE caixa SET justificativa = justificativa || ' [data corrigida: antes ' || to_char(data_movimento,'DD/MM/YYYY') || ']', " +
           "data_movimento = ?::date + data_movimento::time, editado_por=?, editado_em=?::timestamp WHERE emprestimo_id=? AND tipo='SAIDA'",
      params: [novaDataISO, quem, agora, emp.id],
    });
    await DB.lote(comandos);
    let msg = "Data de desembolso do empréstimo nº " + emp.id + " alterada para " + Regras.data(novaDataISO) + ".";
    if (moverPrestacoes && diff !== 0) msg += " As prestações andaram " + Math.abs(diff) + " dia(s) " + (diff < 0 ? "para trás." : "para a frente.");
    else msg += " As prestações não mudaram.";
    return { ok: true, msg };
  }

  // ---------- Reconciliar o caixa ----------
  // Histórico das reconciliações do caixa (o mesmo do PC: CaixaDAO, "📜 Histórico")
  async function historicoReconciliacoes() {
    return (await DB.consultar("SELECT data_referencia, saldo_sistema, saldo_contado, diferenca, ajuste_caixa_id, COALESCE(observacao, '') AS observacao, " +
      "COALESCE(feito_por, '') AS feito_por, feito_em FROM caixa_reconciliacoes ORDER BY feito_em DESC, id DESC LIMIT 300", []))
      .map((r) => ({ dataReferencia: Regras.dataBase(r.data_referencia), saldoSistema: Number(r.saldo_sistema), saldoContado: Number(r.saldo_contado),
        diferenca: Number(r.diferenca), ajusteId: r.ajuste_caixa_id ? Number(r.ajuste_caixa_id) : null, observacao: r.observacao, feitoPor: r.feito_por, feitoEm: r.feito_em }));
  }

  async function reconciliar(contado, observacao, registarAjuste, quem) {
    contado = Regras.arredondar(contado);
    if (!(contado >= 0)) return { ok: false, msg: "Indique o valor contado." };
    const sistema = (await saldoCaixa()).saldo;
    const diferenca = Regras.arredondar(contado - sistema);
    const obs = (observacao || "").trim();
    const agora = Regras.agoraLocal();
    const hoje = Regras.hojeISO();
    const comandos = [];
    if (registarAjuste && Math.abs(diferenca) > 0.005) {
      const desc = "Ajuste de reconciliação (" + (diferenca > 0 ? "sobra" : "falta") + ")" + (obs ? " - " + obs : "");
      comandos.push({
        sql: "WITH ajuste AS (INSERT INTO caixa (tipo, valor, justificativa, categoria, registado_por, data_movimento) " +
             "VALUES (?, ?::numeric, ?, 'AJUSTE', ?, ?::timestamp) RETURNING id) " +
             "INSERT INTO caixa_reconciliacoes (data_referencia, saldo_sistema, saldo_contado, diferenca, ajuste_caixa_id, observacao, feito_por, feito_em) " +
             "SELECT ?::date, ?::numeric, ?::numeric, ?::numeric, ajuste.id, ?, ?, ?::timestamp FROM ajuste",
        params: [diferenca > 0 ? "ENTRADA" : "SAIDA", Math.abs(diferenca), desc.substring(0, 255), quem, agora,
                 hoje, sistema, contado, diferenca, obs, quem, agora],
      });
    } else {
      comandos.push({
        sql: "INSERT INTO caixa_reconciliacoes (data_referencia, saldo_sistema, saldo_contado, diferenca, ajuste_caixa_id, observacao, feito_por, feito_em) " +
             "VALUES (?::date, ?::numeric, ?::numeric, ?::numeric, NULL, ?, ?, ?::timestamp)",
        params: [hoje, sistema, contado, diferenca, obs, quem, agora],
      });
    }
    comandos.push({ sql: "UPDATE caixa SET reconciliado_em=? WHERE reconciliado_em IS NULL", params: [agora] });
    await DB.lote(comandos);
    let msg = "Reconciliação registada. Saldo do sistema " + Regras.mt(sistema) + ", contado " + Regras.mt(contado) + ".";
    if (Math.abs(diferenca) > 0.005) msg += " Diferença: " + (diferenca > 0 ? "sobra " : "falta ") + Regras.mt(Math.abs(diferenca)) + (registarAjuste ? " (ajuste registado)." : ".");
    else msg += " Sem diferença. ✔";
    return { ok: true, msg };
  }

  // ---------- Assistente de IA (Gemini) ----------
  const MODELOS_IA = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"];
  async function iaPerguntar(contexto, historico, pergunta) {
    const chave = DB.chaveGemini();
    if (!chave) return { texto: "O assistente de IA não está configurado (falta a chave no código de ligação).", online: false };
    const contents = (historico || []).map((m) => ({ role: m.user ? "user" : "model", parts: [{ text: m.texto }] }));
    contents.push({ role: "user", parts: [{ text: pergunta }] });
    const body = JSON.stringify({
      system_instruction: { parts: [{ text: contexto }] },
      contents, generationConfig: { temperature: 0.4, maxOutputTokens: 2048 },
    });
    for (const modelo of MODELOS_IA) {
      try {
        const resp = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + modelo + ":generateContent?key=" + encodeURIComponent(chave),
          { method: "POST", headers: { "Content-Type": "application/json" }, body });
        if (!resp.ok) continue;
        const j = await resp.json();
        const t = (((j.candidates || [])[0] || {}).content || {}).parts;
        const texto = t ? t.map((p) => p.text || "").join("") : "";
        if (texto.trim()) return { texto: texto.trim(), online: true };
      } catch (e) { /* tenta o próximo modelo */ }
    }
    return { texto: "Não consegui falar com o serviço de IA (sem Internet ou sem acesso ao modelo). Tente de novo.", online: false };
  }

  // ---------- SMS enviados (só leitura; a tabela existe apenas na base real) ----------
  // Recado aos clientes por SMS (como o PC, SmsDAO.EnfileirarRecado): fica na fila sms_fila e é enviado pelo
  // telemóvel de envio ou pelo envio automático pela Internet. Cada cliente recebe "Caro(a) <nome>," + recado + a marca.
  async function smsEnfileirarRecado(clientes, texto, quem) {
    texto = (texto || "").trim();
    if (!clientes.length) return { ok: false, msg: "Escolha pelo menos um cliente." };
    if (!texto) return { ok: false, msg: "Escreva o recado." };
    if (texto.length > 600) return { ok: false, msg: "O recado pode ter no máximo 600 caracteres." };
    const agora = Regras.agoraLocal();
    await DB.lote(clientes.map((c) => ({
      sql: "INSERT INTO sms_fila (criado_em, criado_por, tipo, cliente_id, nome, telefone, texto) VALUES (?::timestamp, ?, 'RECADO', ?, ?, ?, ?)",
      params: [agora, quem, c.id, c.nome, c.telefone || "", texto] })));
    DB.limparCache();
    return { ok: true, msg: "Recado guardado para " + clientes.length + " cliente(s). É enviado em poucos minutos." };
  }

  // Limpar o histórico de SMS (como no PC e no Android): antesDeISO = apaga o anterior a esse dia; null = tudo.
  // Os pedidos que ainda estão na fila (por enviar) nunca são apagados.
  async function smsLimparHistorico(antesDeISO) {
    const p = antesDeISO ? [antesDeISO, antesDeISO] : [];
    const r = await DB.consultar("WITH a AS (DELETE FROM sms_cobranca" + (antesDeISO ? " WHERE dia < ?::date" : "") + " RETURNING 1), " +
      "b AS (DELETE FROM sms_fila WHERE estado NOT IN ('PENDENTE', 'A_ENVIAR')" + (antesDeISO ? " AND criado_em < ?::date" : "") + " RETURNING 1) " +
      "SELECT (SELECT COUNT(*) FROM a) + (SELECT COUNT(*) FROM b) AS n", p);
    DB.limparCache();
    return Number(r[0] ? r[0].n : 0);
  }

  // Apagar SMS um a um. itens = [{ origem: "C" (sms_cobranca, histórico) | "F" (sms_fila, recados e pedidos), id }].
  // Um pedido da fila que o envio automático já está a enviar (A_ENVIAR) não é apagado: devolve-o em "aEnviar".
  async function smsApagar(itens) {
    const ids = (o) => "{" + itens.filter((i) => i.origem === o).map((i) => Number(i.id)).join(",") + "}";
    const r = await DB.consultar(
      "WITH a AS (DELETE FROM sms_cobranca WHERE id = ANY(?::int[]) RETURNING 1), " +
      "b AS (DELETE FROM sms_fila WHERE id = ANY(?::int[]) AND estado <> 'A_ENVIAR' RETURNING 1) " +
      "SELECT (SELECT COUNT(*) FROM a) + (SELECT COUNT(*) FROM b) AS n", [ids("C"), ids("F")]);
    DB.limparCache();
    const n = Number(r[0] ? r[0].n : 0);
    return { n, aEnviar: itens.length - n };
  }

  // Cancelar todos os pedidos que ainda estão na fila por enviar (PENDENTE)
  async function smsCancelarFila() {
    const r = await DB.consultar("WITH b AS (DELETE FROM sms_fila WHERE estado = 'PENDENTE' RETURNING 1) SELECT COUNT(*) AS n FROM b", []);
    DB.limparCache();
    return Number(r[0] ? r[0].n : 0);
  }

  // deISO/ateISO opcionais: só os SMS enviados nesse período (sem período = os 100 mais recentes)
  async function smsEnviadosListar(deISO, ateISO) {
    try {
      const comPer = !!(deISO && ateISO);
      return (await DB.consultar(
        "SELECT COALESCE(nome,'') AS nome, telefone, data_movimento_sms AS quando, COALESCE(texto,'') AS texto, " +
        "COALESCE(estado,'') AS estado, COALESCE(valor,0) AS valor, origem, id, COALESCE(dia_iso,'') AS dia_iso FROM (" +
        "SELECT nome, telefone, to_char(enviado_em,'DD/MM/YYYY HH24:MI') AS data_movimento_sms, texto, estado, valor, enviado_em, id, " +
        "'C' AS origem, to_char(dia,'YYYY-MM-DD') AS dia_iso " +
        "FROM sms_cobranca WHERE enviado_em IS NOT NULL" + (comPer ? " AND enviado_em::date BETWEEN ?::date AND ?::date" : "") +
        // + os recados (e pedidos) da fila: aparecem logo, "na fila" até serem enviados
        " UNION ALL SELECT (CASE tipo WHEN 'COBRANCA' THEN 'Cobrança a todos (pedido)' ELSE nome END), COALESCE(telefone, ''), " +
        "to_char(criado_em,'DD/MM/YYYY HH24:MI'), (CASE WHEN tipo = 'RECADO' THEN 'Recado: ' ELSE '' END) || COALESCE(texto, ''), estado, 0, criado_em, id, " +
        "'F', NULL " +
        "FROM sms_fila" + (comPer ? " WHERE criado_em::date BETWEEN ?::date AND ?::date" : "") +
        ") t ORDER BY enviado_em DESC NULLS LAST, id DESC LIMIT " + (comPer ? 1000 : 100), comPer ? [deISO, ateISO, deISO, ateISO] : []))
        .map((r) => ({ nome: r.nome, telefone: r.telefone, quando: r.quando, texto: r.texto, estado: r.estado, valor: Number(r.valor),
          origem: r.origem, id: Number(r.id), dia: r.dia_iso }));
    } catch (e) { return null; }   // null = tabela não existe nesta base
  }

  return {
    autenticar, obterUtilizador, idAdminPrincipal, registarAcesso, senhaCorreta, ultimaGarantia, smsJaEnviados, registarSmsManual, smsSemAlerta, smsClientesAlerta, smsDefinirAlertas, avisarEntradaBloqueada, balanco, cobrancasPrevistas, topClientes,
    graficoEntradasSaidas, graficoEvolucaoCaixa,
    listarClientes, listarEmprestimos, listarPorPagar, listarCobrancas, listarPorEmprestimo, listarPagas,
    movimentosPeriodo,
    saldoCaixa, caixaDoDia, ultimosMovimentos, registarPagamento,
    registarCliente, atualizarCliente, novoCodigoAcesso, eliminarCliente, poupancaSaldo,
    classificarClientes, pedirEmprestimo, listarPendentes, aprovar, rejeitar, eliminarPendente, anular,
    registarCaixa, listarUtilizadores, criarUtilizador, atualizarUtilizador, eliminarUtilizador,
    alterarSenha, alterarNome, listarNotificacoes, contarNaoLidas, marcarLidas, removerNotificacao, removerNotificacoes, smsApagar, smsCancelarFila, rejeitadosEsvaziar,
    configLer, configGravar, sinoAtivo, smsAutomaticoAtivo, definirSmsAutomatico,
    PLANOS, METODOS, licencaEstado, licencaNovaExpiracao, licencaHistorico, licencaPagar,
    poupancaSaldos, poupancaMovimentos, poupancaNoPeriodo, poupancaApagarMovimento, poupancaLevantar,
    lixoCaixaListar, lixoCaixaRestaurar, lixoCaixaEliminar, lixoCaixaEsvaziar, lixoPreverAnulacao, lixoAnularPagamento, ehPagamento,
    enviarRecado, recadosEnviados, apagarRecado, historicoReconciliacoes, smsLimparHistorico, smsEnfileirarRecado, assinaturaSessao,
    balancoEmprestimosPeriodo, caixaPeriodo, graficoEntradasSaidasPeriodo, graficoEvolucaoCaixaPeriodo, topClientesPeriodo, ultimosMovimentosPeriodo,
    rejeitadosListar, rejeitadoRestaurar, rejeitadoEliminar,
    acessosListar, acessosApagar, movimentosDoDia, smsEnviadosListar,
    alterarMulta, reporMulta, pararMulta, reativarMulta,caixaEditar, caixaOcultar, caixaApagar, caixaPreverApagar, caixaPreverEditar, movimentosCaixa,
    alterarVencimento, alterarDataDesembolso, reconciliar, iaPerguntar,
    porPagarDoCliente, emprestimosDoCliente,
    fotoPerfil, guardarFoto, removerFoto,
    _nome: "",
  };
})();
