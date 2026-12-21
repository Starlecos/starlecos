// Puxa ativamente os pagamentos enviados via Mercado Pago (despesas) direto
// da API de busca, em vez de esperar o webhook (mp-webhook.js) — achado real
// (21/12/2026): o webhook nunca recebeu nada de verdade (mp_pagamentos_pendentes
// e contas_pagas com pagamento=Mercado Pago sempre vazios), enquanto a conta
// real tem milhares de pagamentos. Provavelmente o webhook nunca foi
// registrado certo no painel do MP, ou parou de ser chamado — em vez de
// depurar isso (não dá pra testar sem esperar um pagamento real), essa
// function faz o mesmo trabalho ativamente puxando o histórico.
//
// Mesma regra de negócio do mp-webhook.js: só conta como despesa pagamento
// onde a PRÓPRIA conta (Starlecos) é quem paga (payer.id = USER_ID), não
// quem recebe. Diferença: exclui account_fund/partition_transfer — são
// movimentações internas entre contas/saldo da própria Starlecos (ex:
// transferir entre carteiras do mesmo CNPJ), não despesa de verdade pra
// fornecedor (achado real testando: filtrar só por payer.id pegava esses
// como "despesa" por engano, o payer e o collector são a mesma conta).
const SUPABASE_URL = 'https://pfaounkchpyfhlsdailo.supabase.co';
const USER_ID = '1781620508';

function svcHeaders() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
}

exports.handler = async function(event) {
  const headers = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
  try {
    const token = process.env.MP_ACCESS_TOKEN;
    if (!token) return { statusCode: 500, headers, body: JSON.stringify({ error: 'MP_ACCESS_TOKEN não configurado' }) };

    const params = event.queryStringParameters || {};
    const offset = parseInt(params.offset) || 0;
    const limit = Math.min(parseInt(params.limit) || 50, 50);
    const begin = params.begin_date || '';
    const end = params.end_date || '';

    let url = `https://api.mercadopago.com/v1/payments/search?sort=date_created&criteria=desc&limit=${limit}&offset=${offset}&payer.id=${USER_ID}`;
    if (begin) url += `&range=date_created&begin_date=${encodeURIComponent(begin)}`;
    if (end) url += `&end_date=${encodeURIComponent(end)}`;

    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const data = await res.json();
    if (!res.ok || !Array.isArray(data.results)) {
      throw new Error('Busca MP falhou (' + res.status + '): ' + JSON.stringify(data).slice(0, 300));
    }

    // Achado real (21/12/2026): quando a busca usa o filtro "payer.id=" na
    // URL, a resposta some com o objeto aninhado "payer" e manda o id só
    // como campo solto "payer_id" — sem esse fallback, TODO item vinha com
    // payer undefined e o filtro abaixo descartava 100% dos resultados.
    const candidatos = data.results.filter(p => {
      const payerId = (p.payer && p.payer.id) || p.payer_id;
      return p.status === 'approved' &&
        p.operation_type !== 'account_fund' &&
        p.operation_type !== 'partition_transfer' &&
        payerId && String(payerId) === USER_ID;
    });

    const loteContas = [];
    candidatos.forEach(pag => {
      const dataRaw = pag.date_approved || pag.date_created;
      const dataFmt = dataRaw
        ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(dataRaw))
        : '';
      const valor = Math.abs(pag.transaction_amount || 0);
      // Achado real (21/12/2026): PIX enviado vem com payment_method_id='pix'
      // e description SEMPRE null na API do MP — sem isso, caía no genérico
      // "Pagamento MP #123" e ficava impossível de achar/reconhecer como PIX
      // na tela. O alias (chave PIX usada) às vezes aparece em
      // bank_info.collector, o resto normalmente vem tudo null.
      const bankInfo = pag.point_of_interaction && pag.point_of_interaction.transaction_data &&
        pag.point_of_interaction.transaction_data.bank_info && pag.point_of_interaction.transaction_data.bank_info.collector;
      const aliasPix = bankInfo && (bankInfo.account_holder_name || bankInfo.long_name || bankInfo.account_alias);
      const descricao = pag.description ||
        (pag.payment_method_id === 'pix' ? 'PIX enviado' + (aliasPix ? ' — ' + aliasPix : '') : 'Pagamento MP #' + pag.id);
      const fornecedor = (pag.collector && pag.collector.email) ? pag.collector.email : (aliasPix || '—');

      // Só contas_pagas (achado real 21/12/2026: mp_pagamentos_pendentes era
      // tabela duplicada sem necessidade — a aba MP Pagamentos agora é só um
      // filtro sobre contas_pagas por categoria).
      loteContas.push({
        id: Number(pag.id), data: dataFmt, valor, descricao,
        categoria: 'A Classificar', pagamento: 'Mercado Pago', fornecedor: fornecedor || '—',
        comprovante: 'MP #' + pag.id
      });
    });

    if (loteContas.length) {
      await fetch(SUPABASE_URL + '/rest/v1/contas_pagas', {
        method: 'POST', headers: { ...svcHeaders(), Prefer: 'return=minimal,resolution=ignore-duplicates' },
        body: JSON.stringify(loteContas)
      });
    }

    const totalPagina = data.results.length;
    const totalGeral = data.paging ? data.paging.total : (offset + totalPagina);
    return {
      statusCode: 200, headers,
      body: JSON.stringify({
        offset, total_pagina: totalPagina, total_geral: totalGeral,
        encontrados: candidatos.length, fim: offset + totalPagina >= totalGeral || totalPagina === 0
      })
    };
  } catch (e) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: e.message }) };
  }
};
