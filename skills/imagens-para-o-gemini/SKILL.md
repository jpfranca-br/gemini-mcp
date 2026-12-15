---
name: imagens-para-o-gemini
description: Leva ao Gemini (generate_image, generate_video, ask_gemini) uma imagem que o usuário anexou ou tem no Drive, criando um link público temporário pelo Google Drive. Use quando ele quiser que o Gemini use, edite, anime ou avalie uma foto que não tem link público.
---

# Imagens do usuário para o Gemini

As ferramentas do Gemini (`reference_images` em `generate_image`, `image_url` em `generate_video`, `image_urls` em `ask_gemini`) só aceitam um endereço http(s) que entregue a imagem pura. Um anexo do chat não tem endereço. Esta skill cria um endereço temporário pelo Google Drive do usuário, usa e depois apaga, sem trabalho para ele.

## Quando não precisa de nada

- Link devolvido pelo próprio servidor do Gemini (`.../files/...`): use direto.
- Link público direto de uma imagem (abre a imagem, não uma página): use direto.

## Do que precisa

1. **Conector do Google Drive** ligado nesta conversa. Sem ele, diga em uma frase que o conector do Google Drive resolve isso e peça um link público direto da imagem.
2. **Uma pasta do usuário compartilhada como "Qualquer pessoa com o link"**. Procure o link dessa pasta na conversa e no que você sabe do usuário. Se não souber, pergunte uma vez, em uma frase, e ofereça criar uma:
   - Se ele aceitar, crie a pasta `Gemini – imagens temporárias` no Drive dele (`create_file` com `contentMimeType: application/vnd.google-apps.folder`) e compartilhe com `share_file`, `permissionId: "anyoneWithLink"`, `role: "reader"`. Peça o ok dele antes de compartilhar, porque isso torna público o que entrar ali.
   - Se ele passar um link, pegue o ID da pasta (o trecho depois de `/folders/`).
   - Confira com `get_file_metadata` que é uma pasta e que `visibility` não é `PRIVATE`/`limited`. Se for, explique em uma frase e peça para mudar o compartilhamento para "Qualquer pessoa com o link".
   - Nunca use pasta de outro usuário nem uma pasta que você só conhece de exemplo.

## Passo a passo

1. **Coloque a imagem na pasta pública.**
   - **Anexo no chat:** ache o arquivo (normalmente em `/mnt/user-data/uploads/`), calcule o SHA-256 (`sha256sum <arquivo>`) e envie com `create_file`:
     - `title`: nome original do arquivo
     - `parentId`: ID da pasta pública
     - `contentMimeType`: tipo real (`image/jpeg`, `image/png`, `image/webp`…)
     - `disableConversionToGoogleType: true`
     - `base64Content`: `sha256:<hash>:<caminho absoluto>` (referência de arquivo; não digite o base64)
     Confira que o `fileSize` devolvido é igual ao tamanho do arquivo.
   - **Imagem que já está no Drive dele** (link `drive.google.com/file/d/<ID>/...` ou nome do arquivo): faça uma cópia na pasta pública com `copy_file`. Não mexa no compartilhamento do original.
   - **Imagem que ele não anexou:** peça para anexar a foto nesta conversa. É o único passo dele.
2. **Monte o link direto:** `https://drive.google.com/uc?export=download&id=<ID do arquivo na pasta pública>`.
3. **Chame a ferramenta do Gemini** com esse link no campo de imagem.
   - Se o servidor responder que não é imagem (`text/html`), o arquivo não está público: confira o compartilhamento da pasta.
   - Formatos HEIC podem falhar; se tiver como executar código, converta para JPEG antes de enviar.
4. **Limpe ao terminar** (quando a ferramenta devolver o resultado final, não um `job_id` ainda rodando):
   - Mova o arquivo para fora da pasta pública com `update_file`, `parentId: "root"`. Isso já corta o acesso público.
   - Depois mande para a lixeira com `trash_file`. Só a lixeira **não** corta o acesso: um arquivo na lixeira dentro da pasta pública continua abrindo pelo link.
   - Se o usuário ainda for usar a mesma foto (por exemplo, outras variações), mantenha até ele terminar e limpe no fim.
5. **Conte em uma linha** o que fez: que a foto ficou pública só durante o uso e já saiu da pasta pública.

## Cuidados

- Tudo que entra na pasta pública fica acessível para quem tiver o link enquanto estiver lá. Só envie a imagem que o usuário pediu para usar.
- Não envie documentos, prints com dados pessoais ou fotos de terceiros sem o usuário pedir explicitamente.
- Use só imagens: se o anexo não for imagem, diga que o Gemini aqui só recebe imagens.
