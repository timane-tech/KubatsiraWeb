/*
 * Dinheiro que se mexe com o telemóvel.
 * As notas e moedas do ecrã de entrada e do cabeçalho reagem ao aparelho:
 *  - inclinar  -> escorregam devagar para o lado que desce (com profundidade: as maiores mexem mais);
 *  - abanar    -> ficam para trás por inércia, batem, giram e balançam até parar, cada uma à sua maneira.
 * No computador seguem o rato, de leve.
 * Física de molas (posição, rotação e escala) a 60 fps; quando tudo pára, o ciclo dorme (poupa bateria).
 * No iPhone o Safari só dá o sensor depois de um toque: o pedido de permissão vai no primeiro toque.
 */
(function () {
  "use strict";
  const SEL = ".login-dinheiro > span, .cab-dinheiro > span";
  const MAX = 70;          // deslocamento máximo (px) de uma nota
  let itens = [];          // [{el, svg, rot, k, rigidez, amort, x,y,r,s, vx,vy,vr,vs}]
  let alvoX = 0, alvoY = 0;          // inclinação suavizada (-1..1)
  let baseBeta = null, baseGamma = null;   // posição "normal" de quem segura o telemóvel
  let impulsoX = 0, impulsoY = 0, impulsoGiro = 0;
  let ultimo = 0, aCorrer = false, sensorAtivo = false;
  let filtroX = 0, filtroY = 0, filtroZ = 0, temFiltro = false;

  function recolher() {
    const els = document.querySelectorAll(SEL);
    if (itens.length === els.length && itens.every((it, i) => it.el === els[i])) return;
    itens = Array.from(els, (el, i) => {
      const svg = el.firstElementChild;
      const larg = el.offsetWidth || 60;
      const cab = !!el.closest(".cab-dinheiro");
      const rot = parseFloat(el.style.getPropertyValue("--rot")) || 0;
      if (svg) svg.style.transformOrigin = "50% 50%";
      // Profundidade: as grandes estão "mais perto" e mexem mais; no cabeçalho tudo é mais contido
      const k = Math.min(1.25, 0.45 + larg / 140) * (cab ? 0.45 : 1);
      // Cada uma tem a sua mola: umas balançam mais depressa, outras flutuam mais soltas
      const semente = Math.sin(i * 12.9898) * 43758.5453; const aleat = semente - Math.floor(semente);
      return { el, svg, rot, k, aleat, rigidez: 26 + aleat * 30, amort: 3.2 + (1 - aleat) * 2.6,
        x: 0, y: 0, r: 0, s: 0, vx: 0, vy: 0, vr: 0, vs: 0 };
    });
  }

  function acordar() {
    if (aCorrer || document.hidden) return;
    aCorrer = true; ultimo = 0;
    requestAnimationFrame(passo);
  }

  function passo(t) {
    if (document.hidden) { aCorrer = false; return; }
    const dt = ultimo ? Math.min(0.033, (t - ultimo) / 1000) : 0.016;
    ultimo = t;
    recolher();
    if (!itens.length) { aCorrer = false; return; }
    let energia = 0;
    const ix = impulsoX, iy = impulsoY, ig = impulsoGiro;
    impulsoX = impulsoY = impulsoGiro = 0;
    for (const it of itens) {
      if (!it.el.isConnected) continue;
      // Pancada do abanão: cada nota recebe-a com o seu peso e uma pitada de acaso
      if (ix || iy || ig) {
        const v = 0.75 + it.aleat * 0.5;
        it.vx += ix * it.k * v;
        it.vy += iy * it.k * v;
        it.vr += ig * (it.aleat > 0.5 ? 1 : -1) * (0.6 + it.aleat) * (it.k > 0.6 ? 1 : 0.6);
        it.vs += Math.min(0.9, Math.hypot(ix, iy) / 900) * (0.5 + it.aleat);
      }
      const tx = alvoX * MAX * it.k, ty = alvoY * MAX * it.k;
      const tr = alvoX * 14 * it.k;   // ao inclinar, viram um pouco, como papel a deslizar
      it.vx += (-it.rigidez * (it.x - tx) - it.amort * it.vx) * dt;
      it.vy += (-it.rigidez * (it.y - ty) - it.amort * it.vy) * dt;
      it.vr += (-it.rigidez * 0.8 * (it.r - tr) - it.amort * 0.9 * it.vr) * dt;
      it.vs += (-90 * it.s - 9 * it.vs) * dt;
      it.x += it.vx * dt; it.y += it.vy * dt; it.r += it.vr * dt; it.s += it.vs * dt;
      // Limite macio: nunca saem disparadas para fora
      const lim = MAX * 1.6 * it.k;
      if (Math.abs(it.x) > lim) { it.x = Math.sign(it.x) * lim; it.vx *= -0.4; }
      if (Math.abs(it.y) > lim) { it.y = Math.sign(it.y) * lim; it.vy *= -0.4; }
      it.s = Math.max(-0.25, Math.min(0.35, it.s));
      energia += Math.abs(it.vx) + Math.abs(it.vy) + Math.abs(it.vr) + Math.abs(it.vs) * 50 +
        Math.abs(it.x - tx) + Math.abs(it.y - ty);
      if (it.svg) {
        it.svg.style.transform = `translate3d(${it.x.toFixed(2)}px,${it.y.toFixed(2)}px,0) ` +
          `rotate(${(it.rot + it.r).toFixed(2)}deg) scale(${(1 + it.s).toFixed(3)})`;
      }
    }
    // Tudo parado e sem sensor a mexer: dorme até haver movimento
    if (energia < 0.05 * itens.length && !sensorAtivo) { aCorrer = false; return; }
    requestAnimationFrame(passo);
  }

  // Ângulo do ecrã (deitado / ao alto) para os eixos baterem certo com o que se vê
  function anguloEcra() {
    const a = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
    return ((a % 360) + 360) % 360;
  }
  function paraEcra(x, y) {
    switch (anguloEcra()) {
      case 90: return [-y, x];
      case 180: return [-x, -y];
      case 270: return [y, -x];
      default: return [x, y];
    }
  }

  let ultimaInclinacao = 0;
  function aoInclinar(e) {
    if (e.beta == null || e.gamma == null) return;
    sensorAtivo = true; ultimaInclinacao = performance.now();
    let beta = e.beta, gamma = e.gamma;
    if (baseBeta === null) { baseBeta = beta; baseGamma = gamma; }
    // A posição de repouso acompanha devagar a mão de quem segura: o centro é "como o tenho agora"
    baseBeta += (beta - baseBeta) * 0.006;
    baseGamma += (gamma - baseGamma) * 0.006;
    const dx = Math.max(-1, Math.min(1, (gamma - baseGamma) / 28));
    const dy = Math.max(-1, Math.min(1, (beta - baseBeta) / 28));
    const [ex, ey] = paraEcra(dx, dy);
    alvoX += (ex - alvoX) * 0.25;
    alvoY += (ey - alvoY) * 0.25;
    acordar();
  }

  let ultimoAbanao = 0;
  function aoMover(e) {
    let ax, ay, az;
    const a = e.acceleration;
    if (a && a.x != null) { ax = a.x; ay = a.y; az = a.z || 0; }
    else {
      // Sem aceleração "limpa": tira a gravidade com um filtro (passa-alto)
      const g = e.accelerationIncludingGravity;
      if (!g || g.x == null) return;
      if (!temFiltro) { filtroX = g.x; filtroY = g.y; filtroZ = g.z || 0; temFiltro = true; }
      filtroX += (g.x - filtroX) * 0.1; filtroY += (g.y - filtroY) * 0.1; filtroZ += ((g.z || 0) - filtroZ) * 0.1;
      ax = g.x - filtroX; ay = g.y - filtroY; az = (g.z || 0) - filtroZ;
    }
    const forca = Math.hypot(ax, ay, az);
    if (forca < 1.2) return;               // tremura da mão: ignora
    // Inércia: o telemóvel vai para um lado, o dinheiro fica para trás (eixo y do sensor aponta para cima)
    const [ex, ey] = paraEcra(-ax, ay);
    impulsoX += ex * 26;
    impulsoY += ey * 26;
    impulsoGiro += forca * 9 * (Math.random() < 0.5 ? -1 : 1);
    // Abanão forte: as notas dão um salto (empurrão para fora em todas as direções)
    const agora = performance.now();
    if (forca > 12 && agora - ultimoAbanao > 250) {
      ultimoAbanao = agora;
      for (const it of itens) {
        const ang = it.aleat * Math.PI * 2;
        it.vx += Math.cos(ang) * forca * 14 * it.k;
        it.vy += Math.sin(ang) * forca * 14 * it.k;
        it.vr += (it.aleat - 0.5) * forca * 60;
        it.vs += 0.6 + it.aleat * 0.6;
      }
    }
    acordar();
  }

  // O sensor parou (ex.: telemóvel pousado ou sem permissão): deixa o ciclo dormir
  setInterval(() => { if (sensorAtivo && performance.now() - ultimaInclinacao > 1500) { sensorAtivo = false; } }, 1000);

  function ligarSensores() {
    window.addEventListener("deviceorientation", aoInclinar, { passive: true });
    window.addEventListener("devicemotion", aoMover, { passive: true });
  }

  // Liga já (Android/Chrome dão o sensor sem perguntar; repetir o mesmo ouvinte não o duplica)
  if ("DeviceOrientationEvent" in window || "DeviceMotionEvent" in window) ligarSensores();
  const precisaPermissao = typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function";
  if (precisaPermissao) {
    // iPhone/iPad: a permissão só pode ser pedida dentro de um toque
    let pedido = false;
    const pedir = () => {
      if (pedido) return; pedido = true;
      document.removeEventListener("touchend", pedir, true);
      document.removeEventListener("click", pedir, true);
      const pM = DeviceMotionEvent.requestPermission().catch(() => "denied");
      const pO = (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function")
        ? DeviceOrientationEvent.requestPermission().catch(() => "denied") : Promise.resolve("granted");
      Promise.all([pM, pO]).then(([m, o]) => { if (m === "granted" || o === "granted") ligarSensores(); });
    };
    document.addEventListener("touchend", pedir, true);
    document.addEventListener("click", pedir, true);
  }

  // Computador: segue o rato de leve; um movimento rápido também dá um pequeno abanão
  let ratoX = null, ratoY = null, ratoT = 0;
  window.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" || sensorAtivo) return;
    const w = window.innerWidth || 1, h = window.innerHeight || 1;
    alvoX = ((e.clientX / w) - 0.5) * 0.5;
    alvoY = ((e.clientY / h) - 0.5) * 0.5;
    const agora = performance.now();
    if (ratoX !== null && agora - ratoT < 60) {
      const vx = (e.clientX - ratoX) / Math.max(8, agora - ratoT);
      const vy = (e.clientY - ratoY) / Math.max(8, agora - ratoT);
      if (Math.hypot(vx, vy) > 2.5) { impulsoX -= vx * 40; impulsoY -= vy * 40; impulsoGiro += (Math.random() - 0.5) * 120; }
    }
    ratoX = e.clientX; ratoY = e.clientY; ratoT = agora;
    acordar();
  }, { passive: true });

  document.addEventListener("visibilitychange", () => { if (!document.hidden) acordar(); });
})();
