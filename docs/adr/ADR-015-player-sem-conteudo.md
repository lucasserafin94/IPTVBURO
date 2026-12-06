# ADR-015 — Player sem serviço de conteúdo nem lista enviada por revenda

- Estado: implementado na branch `player-neutro` (Android/Android TV, Windows e Samsung)
- Data: 7 de dezembro de 2026
- Substitui: ADR-014

## Contexto

O app declara que não fornece, hospeda nem revende conteúdo. Mesmo assim oferecia GoDorama e
No Privado em guias próprias e, a cada abertura, buscava no servidor uma lista deixada pela revenda.
A ADR-014 já registrava que não havia prova de licença para o No Privado.

## Decisão

1. `WebServices.offered` é vazia: nenhuma guia, cartão ou opção de configuração aparece.
2. `WebServices.all` continua existindo só para localizar e apagar logins salvos por versões antigas.
3. Os aplicativos não buscam mais listas no servidor. O usuário adiciona a própria fonte.
4. O código do aparelho continua, para licença e suporte.

## Consequências

- Listas já salvas no aparelho não são apagadas.
- Quem usava só um serviço web passa a ver a tela inicial sem lista.
- O servidor de licenças ainda tem as rotas `/v1/provisioning/*` e o formulário no painel, porque as
  versões já instaladas os usam. Removê-los é uma etapa separada.
- As telas de navegador embutido ficaram sem uso e podem ser removidas depois.
