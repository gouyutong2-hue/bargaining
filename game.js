'use strict';

/* ============================================
   讨价还价博弈 — Bargaining Game
   JavaScript 游戏引擎
   ============================================ */

// ────────────────────────────────────────
// 第一部分：常量与配置
// ────────────────────────────────────────

const GameState = Object.freeze({
  SETUP:            'SETUP',
  INITIALIZED:      'INITIALIZED',
  ROLLING:          'ROLLING',          // 等待玩家掷骰子决定先手
  PLAYER_PROPOSE:   'PLAYER_PROPOSE',
  COMPUTER_DECIDE:  'COMPUTER_DECIDE',
  COMPUTER_PROPOSE: 'COMPUTER_PROPOSE',
  PLAYER_DECIDE:    'PLAYER_DECIDE',
  ACCEPTED:         'ACCEPTED',
  BREAKDOWN:        'BREAKDOWN',
  GAME_OVER:        'GAME_OVER',
});

const DifficultyMode = Object.freeze({
  MODE_1: { id: 1, name: '明牌对明牌', desc: '双方 δ 公开且恒定',              hideDeltaC: false, decayEnabled: false },
  MODE_2: { id: 2, name: '耐心的对手',  desc: '对手 δ 隐藏但耐心不变',         hideDeltaC: true,  decayEnabled: false },
  MODE_3: { id: 3, name: '暴躁的电脑',  desc: '对手 δ 每回合指数衰减，可能破裂', hideDeltaC: false, decayEnabled: true  },
});

const V_OPTIONS = [100, 10000, 1000000];

const DELTA_MIN = 0.5;
const DELTA_MAX = 0.95;
const DECAY_K_MIN = 1;
const DECAY_K_MAX = 5;
const BREAKDOWN_THRESHOLD = 0.3;

// ────────────────────────────────────────
// 第二部分：ComputerPlayer 类
// ────────────────────────────────────────

class ComputerPlayer {
  /**
   * @param {number} deltaC0    - 初始贴现因子 δC(0)
   * @param {object} mode       - DifficultyMode 对象
   * @param {number|null} k     - 衰减系数（仅模式三使用）
   */
  constructor(deltaC0, mode, k = null) {
    this.deltaC0 = deltaC0;
    this.mode = mode;
    this.k = k;
  }

  /** 获取第 t 回合的有效贴现因子 */
  getDeltaC(t) {
    if (this.mode.decayEnabled && this.k !== null) {
      return this.deltaC0 * Math.exp(-this.k * t);
    }
    return this.deltaC0;
  }

  /**
   * 计算电脑的稳态价值 VC(t)
   * 公式: VC(t) = δC(t) × V × (1 - δP) / (1 - δP × δC(t))
   */
  computeVC(deltaP, V, t) {
    const dc = this.getDeltaC(t);
    const numerator = dc * V * (1 - deltaP);
    const denominator = 1 - deltaP * dc;
    // 分母 > 0，因为 δP, δC ∈ [0.5, 0.95]，乘积 ≤ 0.9025
    return numerator / denominator;
  }

  /** 获取初始稳态值 VC(0) —— 用于破裂判断 */
  computeVC0(deltaP, V) {
    return this.computeVC(deltaP, V, 0);
  }

  /**
   * 评估玩家的出价
   * @param {number} playerKeepsS - 玩家要留给自己的金额 S
   * @param {number} deltaP        - 玩家的贴现因子
   * @param {number} V             - 总金额
   * @param {number} t             - 当前回合 (0-based)
   * @returns {{ action: 'accept'|'reject'|'breakdown', vc: number, reason?: string }}
   */
  evaluateOffer(playerKeepsS, deltaP, V, t) {
    const vc = this.computeVC(deltaP, V, t);
    const vc0 = this.computeVC0(deltaP, V);
    const offeredToComputer = V - playerKeepsS;

    // 破裂判断（仅模式三启用）
    if (this.mode.decayEnabled && vc < BREAKDOWN_THRESHOLD * vc0) {
      return {
        action: 'breakdown',
        vc,
        reason: '电脑耐心耗尽，谈判破裂！',
      };
    }

    // 接受判断（浮点比较，给一点容差）
    if (offeredToComputer >= vc - 0.001) {
      return { action: 'accept', vc };
    }

    return { action: 'reject', vc };
  }

  /**
   * 电脑生成反出价
   * 电脑保留: V × (1 - δP) / (1 - δP × δC(t))
   * 给玩家: V - 电脑保留
   */
  generateOffer(deltaP, V, t) {
    const dc = this.getDeltaC(t);
    const denom = 1 - deltaP * dc;
    const computerKeeps = (V * (1 - deltaP)) / denom;
    const playerGets = V - computerKeeps;

    return {
      computerKeeps: Math.round(computerKeeps),
      playerGets: Math.round(playerGets),
      deltaC: dc,
    };
  }
}

// ────────────────────────────────────────
// 第三部分：HistoryLogger 类
// ────────────────────────────────────────

class HistoryLogger {
  constructor() {
    this.entries = [];
  }

  /** @param {{ round: number, type: string, detail: string }} entry */
  addEntry(entry) {
    this.entries.push({
      ...entry,
      id: this.entries.length,
      timestamp: new Date(),
    });
  }

  getAll() {
    return [...this.entries];
  }

  clear() {
    this.entries = [];
  }
}

// ────────────────────────────────────────
// 第四部分：BargainingGame 类
// ────────────────────────────────────────

class BargainingGame {
  constructor() {
    this.state = GameState.SETUP;
    this.V = null;               // 名义金额，始终不变（如 ¥100）
    this.deltaP = null;
    this.deltaC0 = null;
    this.mode = null;
    this.computer = null;
    this.firstMover = null;
    this.currentTurn = null;
    this.round = 0;              // t = 已发生的折现轮数（成交那轮不折现）
    this.lastComputerOffer = null; // { playerGetsNominal, computerKeepsNominal }
    this._pendingPlayerOffer = null; // S（玩家有效值单位下的输入）
    this.result = null;          // { outcome, playerGetsEff, computerGetsNominal, rounds }
    this.history = new HistoryLogger();
  }

  // ── 两个贴现视角 ──

  /** 第 t 轮玩家眼中的有效饼大小: VP(t) = V × δP^t */
  playerPie(t) {
    return Math.round(this.V * Math.pow(this.deltaP, t));
  }

  /** 计算机在第 t 轮的有效贴现因子序列累积: ∏_{i=0}^{t-1} δC(i) */
  _computerCumDiscount(t) {
    let prod = 1;
    for (let i = 0; i < t; i++) {
      prod *= this.computer.getDeltaC(i);
    }
    return prod;
  }

  /** 第 t 轮电脑眼中的有效饼大小: VC(t) = V × ∏_{i=0}^{t-1} δC(i) */
  computerPie(t) {
    return Math.round(this.V * this._computerCumDiscount(t));
  }

  // ── 转换 ──

  /**
   * 玩家有效值 → 名义值
   * 玩家看到饼 VP(t)，输入想保留 S_eff
   * 名义保留 = S_eff / δP^t
   */
  _effToNominal(S_eff, t) {
    const factor = Math.pow(this.deltaP, t);
    return Math.round(S_eff / factor);
  }

  /**
   * 名义值 → 玩家有效值
   * 某个名义金额 X 在玩家眼中的有效值 = X × δP^t
   */
  _nominalToEff(X, t) {
    return Math.round(X * Math.pow(this.deltaP, t));
  }

  // ── 初始化 ──

  /** 初始化游戏参数 */
  init(V, modeId) {
    this.V = V;
    this.mode = Object.values(DifficultyMode).find(m => m.id === modeId);
    this.deltaP = this._randomDelta();
    this.deltaC0 = this._randomDelta();

    const k = this.mode.decayEnabled
      ? DECAY_K_MIN + Math.random() * (DECAY_K_MAX - DECAY_K_MIN)
      : null;

    this.computer = new ComputerPlayer(this.deltaC0, this.mode, k);
    this.firstMover = null;   // 等掷骰子后再决定
    this.round = 0;
    this.history.clear();
    this.result = null;
    this.lastComputerOffer = null;

    // 玩家在 t=0 时的最高稳态收益（名义值 = 有效值，因为 t=0）
    // VP_max = V × (1 - δC(0)) / (1 - δC(0) × δP)
    this.playerMaxSteady = this.V * (1 - this.deltaC0) / (1 - this.deltaC0 * this.deltaP);

    this.state = GameState.INITIALIZED;
  }

  /** 开始游戏 —— 进入掷骰子阶段 */
  startGame() {
    if (this.state !== GameState.INITIALIZED) {
      throw new Error('游戏尚未初始化');
    }
    this.state = GameState.ROLLING;
  }

  /** 玩家掷骰子 —— 随机决定先手并进入第一回合 */
  rollDice() {
    if (this.state !== GameState.ROLLING) return null;

    this.firstMover = Math.random() < 0.5 ? 'player' : 'computer';
    const firstLabel = this.firstMover === 'player' ? '玩家' : '电脑';
    this.history.addEntry({
      round: 0,
      type: 'player_offer',
      detail: `🎲 掷骰子结果：${firstLabel}先手！初始名义金额 ¥${this.V.toLocaleString()}`,
    });

    if (this.firstMover === 'player') {
      this.currentTurn = 'player';
      this.state = GameState.PLAYER_PROPOSE;
    } else {
      this.currentTurn = 'computer';
      this.state = GameState.COMPUTER_PROPOSE;
    }

    return this.firstMover;
  }

  // ── 玩家出价（S 是玩家有效值单位）──

  playerPropose(S_eff) {
    if (this.state !== GameState.PLAYER_PROPOSE) return null;
    S_eff = Math.round(S_eff);
    const pie = this.playerPie(this.round);
    if (S_eff < 0 || S_eff > pie) {
      return { error: `金额必须在 0 到 ¥${pie.toLocaleString()} 之间（你的当前有效值）` };
    }

    // 还原为名义值
    const S_nom = this._effToNominal(S_eff, this.round);
    const computerGetsNom = this.V - S_nom;

    this.history.addEntry({
      round: this.round,
      type: 'player_offer',
      detail: `玩家提议保留 ¥${S_eff.toLocaleString()}（对你现值）＝名义 ¥${S_nom.toLocaleString()}，给电脑名义 ¥${computerGetsNom.toLocaleString()}`,
    });

    this._pendingPlayerOffer = S_eff;
    this.state = GameState.COMPUTER_DECIDE;
    return {};
  }

  // ── 电脑评估（内部全部用名义值）──

  resolveComputerDecision() {
    if (this.state !== GameState.COMPUTER_DECIDE) return null;

    const S_eff = this._pendingPlayerOffer;
    const S_nom = this._effToNominal(S_eff, this.round);
    const computerGetsNom = this.V - S_nom;

    // 电脑用名义 V 计算自己的保留价值 VC(t)
    const result = this.computer.evaluateOffer(S_nom, this.deltaP, this.V, this.round);

    // 对于日志，把 VC 转为玩家有效值显示
    const vcEff = this._nominalToEff(result.vc, this.round);
    const computerGetsEff = this._nominalToEff(computerGetsNom, this.round);

    this.history.addEntry({
      round: this.round,
      type: 'computer_response',
      detail: `电脑保留价值 VC＝名义 ¥${result.vc.toFixed(0)}（对你现值 ¥${vcEff.toLocaleString()}）— ` +
        `你给的电脑份额名义 ¥${computerGetsNom.toLocaleString()}（对你现值 ¥${computerGetsEff.toLocaleString()}）→ ` +
        `电脑${result.action === 'accept' ? '接受 ✓' : result.action === 'breakdown' ? '破裂 ✕' : '拒绝 →'}`,
    });

    if (result.action === 'accept') {
      this.result = {
        outcome: 'accepted',
        playerGetsEff: S_eff,
        playerGetsNom: S_nom,
        computerGetsNom: computerGetsNom,
        rounds: this.round + 1,
      };
      this.state = GameState.ACCEPTED;
    } else if (result.action === 'breakdown') {
      this.result = {
        outcome: 'breakdown',
        playerGetsEff: 0,
        playerGetsNom: 0,
        computerGetsNom: 0,
        rounds: this.round + 1,
      };
      this.state = GameState.BREAKDOWN;
    } else {
      // 电脑拒绝 → round++ (新的一轮，双方都多等了一轮)
      this.currentTurn = 'computer';
      this.round++;
      this.state = GameState.COMPUTER_PROPOSE;
    }

    this._pendingPlayerOffer = null;
    return result;
  }

  // ── 电脑出价（内部名义值，展示转玩家有效值）──

  computerPropose() {
    // 仅模式三：检查破裂
    if (this.mode.decayEnabled) {
      const vcNom = this.computer.computeVC(this.deltaP, this.V, this.round);
      const vc0Nom = this.computer.computeVC0(this.deltaP, this.V);
      if (vcNom < BREAKDOWN_THRESHOLD * vc0Nom) {
        const vcEff = this._nominalToEff(vcNom, this.round);
        const thresholdEff = this._nominalToEff(BREAKDOWN_THRESHOLD * vc0Nom, this.round);
        this.history.addEntry({
          round: this.round,
          type: 'computer_response',
          detail: `电脑耐心耗尽 (VC＝名义 ¥${vcNom.toFixed(0)} < 30%×VC₀＝¥${(BREAKDOWN_THRESHOLD * vc0Nom).toFixed(0)})，谈判破裂 ✕`,
        });
        this.result = { outcome: 'breakdown', playerGetsEff: 0, playerGetsNom: 0, computerGetsNom: 0, rounds: this.round + 1 };
        this.state = GameState.BREAKDOWN;
        return null;
      }
    }

    // 电脑用名义 V 生成出价
    const offerNom = this.computer.generateOffer(this.deltaP, this.V, this.round);
    const computerKeepsNom = Math.round(offerNom.computerKeeps);
    const playerGetsNom = this.V - computerKeepsNom;

    // 转为玩家有效值用于展示
    const t = this.round;
    const playerGetsEff = this._nominalToEff(playerGetsNom, t);
    const computerKeepsEff = this._nominalToEff(computerKeepsNom, t);

    this.lastComputerOffer = {
      playerGetsNom,
      computerKeepsNom,
      playerGetsEff,     // 展示给玩家的值
      computerKeepsEff,  // 用于分账条
    };

    const dcStr = this.mode.hideDeltaC ? '???' : offerNom.deltaC.toFixed(3);
    this.history.addEntry({
      round: this.round,
      type: 'computer_offer',
      detail: `电脑出价：你获得 ¥${playerGetsEff.toLocaleString()}（对你现值）＝名义 ¥${playerGetsNom.toLocaleString()}；` +
        `电脑保留名义 ¥${computerKeepsNom.toLocaleString()} (δC=${dcStr})`,
    });

    this.state = GameState.PLAYER_DECIDE;
    return this.lastComputerOffer;
  }

  // ── 玩家响应 ──

  playerAccept() {
    if (this.state !== GameState.PLAYER_DECIDE) return null;
    const o = this.lastComputerOffer;

    this.history.addEntry({
      round: this.round,
      type: 'player_response',
      detail: `玩家接受 ✓ — 你获得 ¥${o.playerGetsEff.toLocaleString()}（对你现值）`,
    });

    this.result = {
      outcome: 'accepted',
      playerGetsEff: o.playerGetsEff,
      playerGetsNom: o.playerGetsNom,
      computerGetsNom: o.computerKeepsNom,
      rounds: this.round + 1,
    };
    this.state = GameState.ACCEPTED;
    return this.result;
  }

  playerReject() {
    if (this.state !== GameState.PLAYER_DECIDE) return null;

    const oldPie = this.playerPie(this.round);
    const newPie = this.playerPie(this.round + 1);

    this.history.addEntry({
      round: this.round,
      type: 'player_response',
      detail: `玩家拒绝 → 多等一轮：你的有效饼从 ¥${oldPie.toLocaleString()} 缩为 ¥${newPie.toLocaleString()}（×δP=${this.deltaP.toFixed(3)}）`,
    });

    this.currentTurn = 'player';
    this.round++;
    this.state = GameState.PLAYER_PROPOSE;
    return { action: 'reject' };
  }

  playerBreakdown() {
    if (this.state !== GameState.PLAYER_DECIDE) return null;

    this.history.addEntry({
      round: this.round,
      type: 'player_response',
      detail: '玩家选择谈判破裂 ✕',
    });

    this.result = {
      outcome: 'breakdown',
      playerGetsEff: 0,
      playerGetsNom: 0,
      computerGetsNom: 0,
      rounds: this.round + 1,
    };
    this.state = GameState.BREAKDOWN;
    return this.result;
  }

  // ── 信息获取 ──

  getVisibleParams() {
    const params = {
      V: this.V,
      playerPie: this.playerPie(this.round),
      deltaP: this.deltaP,
      mode: this.mode,
      firstMover: this.firstMover,
      currentTurn: this.currentTurn,
      round: this.round,
    };

    if (!this.mode.hideDeltaC) {
      params.deltaC = this.computer.getDeltaC(this.round);
    }

    if (this.mode.decayEnabled) {
      params.k = this.computer.k;
      params.deltaC0 = this.deltaC0;
    }

    return params;
  }

  /**
   * 获取玩家讲价能力评级
   * 比值 = 玩家实得有效值 / t=0 时最高稳态收益
   */
  getRating() {
    if (!this.result || this.result.outcome !== 'accepted') return null;
    const ratio = this.playerMaxSteady > 0
      ? this.result.playerGetsEff / this.playerMaxSteady
      : 0;

    let tier, title, comment, emoji;
    if (ratio >= 0.9) {
      tier = 'S';
      title = '赛级资本家';
      emoji = '👑';
      comment = '宇宙第一无法被占便宜之人';
    } else if (ratio >= 0.5) {
      tier = 'A';
      title = '菜市场无敌手';
      emoji = '💪';
      comment = '和你一起花钱总会被稳稳接住';
    } else if (ratio >= 0.2) {
      tier = 'B';
      title = 'NPC';
      emoji = '🙂';
      comment = '不管怎么说，拿到钱了就好';
    } else {
      tier = 'C';
      title = '冤大头';
      emoji = '🤡';
      comment = '你的对家做梦都会笑醒的';
    }

    return { ratio, tier, title, comment, emoji };
  }

  restart() {
    this.state = GameState.SETUP;
    this.computer = null;
    this.history.clear();
    this.result = null;
    this.round = 0;
    this.lastComputerOffer = null;
    this._pendingPlayerOffer = null;
    this.V = null;
    this.deltaP = null;
    this.deltaC0 = null;
    this.mode = null;
    this.firstMover = null;
    this.currentTurn = null;
    this.playerMaxSteady = null;
  }

  _randomDelta() {
    return DELTA_MIN + Math.random() * (DELTA_MAX - DELTA_MIN);
  }
}

// ────────────────────────────────────────
// 第五部分：UIManager 类
// ────────────────────────────────────────

class UIManager {
  constructor(game) {
    this.game = game;
    this._thinkingTimer = null;  // 管理电脑思考的 setTimeout
    this._cacheDOM();
    this._bindEvents();
    this._addAriaLabels();
  }

  /** 添加无障碍标签 */
  _addAriaLabels() {
    this.els.startBtn.setAttribute('aria-label', '开始游戏');
    this.els.submitOfferBtn.setAttribute('aria-label', '提交出价');
    this.els.acceptBtn.setAttribute('aria-label', '接受电脑提议');
    this.els.rejectBtn.setAttribute('aria-label', '拒绝并还价');
    this.els.breakdownBtn.setAttribute('aria-label', '谈判破裂');
    this.els.breakdownConfirmYes.setAttribute('aria-label', '确认谈判破裂');
    this.els.breakdownConfirmNo.setAttribute('aria-label', '取消破裂');
    this.els.restartBtn.setAttribute('aria-label', '再来一局');
    this.els.newGameBtn.setAttribute('aria-label', '新游戏');
    this.els.offerInput.setAttribute('aria-label', '输入你希望保留的金额');
  }

  /** 折叠/展开说明面板 */
  _toggleInfo() {
    const expanded = this.els.infoToggle.getAttribute('aria-expanded') === 'true';
    if (expanded) {
      this.els.infoToggle.setAttribute('aria-expanded', 'false');
      this.els.infoBody.classList.add('hidden');
    } else {
      this.els.infoToggle.setAttribute('aria-expanded', 'true');
      this.els.infoBody.classList.remove('hidden');
    }
  }

  /** 取消待执行的计时器 */
  _clearThinkingTimer() {
    if (this._thinkingTimer) {
      clearTimeout(this._thinkingTimer);
      this._thinkingTimer = null;
    }
  }

  /** 隐藏电脑思考动画 */
  _hideThinking() {
    this._clearThinkingTimer();
    this.els.computerThinking.classList.add('hidden');
    this.els.computerThinking.classList.remove('active');
  }

  /* ---- DOM 缓存 ---- */
  _cacheDOM() {
    const qs  = s => document.querySelector(s);
    const qsa = s => document.querySelectorAll(s);

    // 设置屏幕
    this.els = {
      setupScreen:     qs('#setup-screen'),
      infoToggle:      qs('#info-toggle'),
      infoBody:        qs('#info-body'),
      gameScreen:      qs('#game-screen'),
      startBtn:        qs('#start-btn'),
      setupHint:       qs('#setup-hint'),
      vRadios:         qsa('input[name="v-option"]'),
      modeRadios:      qsa('input[name="mode-option"]'),
      vCards:          qsa('#v-options .radio-card'),
      modeCards:       qsa('#mode-options .radio-card'),

      // 信息栏
      roundNum:        qs('#round-num'),
      vLabel:          qs('#v-label'),
      vDisplay:        qs('#v-display'),
      dpDisplay:       qs('#dp-display'),
      dcDisplay:       qs('#dc-display'),
      dcLabel:         qs('#dc-label'),
      turnDisplay:     qs('#turn-display'),
      modeExplanation: qs('#mode-explanation'),

      // 游戏面板
      statusMessage:         qs('#status-message'),
      computerOfferSection:  qs('#computer-offer-section'),
      computerOfferToPlayer: qs('#computer-offer-to-player'),
      computerKeeps:         qs('#computer-keeps'),
      splitBar:              qs('#split-bar'),
      playerInputArea:       qs('#player-input-area'),
      offerInput:            qs('#offer-input'),
      offerHint:             qs('#offer-hint'),
      submitOfferBtn:        qs('#submit-offer-btn'),
      inputError:            qs('#input-error'),
      playerDecisionArea:    qs('#player-decision-area'),
      acceptBtn:             qs('#accept-btn'),
      rejectBtn:             qs('#reject-btn'),
      breakdownBtn:          qs('#breakdown-btn'),
      breakdownConfirm:      qs('#breakdown-confirm'),
      breakdownConfirmYes:   qs('#breakdown-confirm-yes'),
      breakdownConfirmNo:    qs('#breakdown-confirm-no'),
      computerThinking:      qs('#computer-thinking'),
      thinkingText:          qs('#thinking-text'),

      // 骰子
      diceArea:             qs('#dice-area'),
      rollBtn:              qs('#roll-dice-btn'),
      diceEmoji:            qs('#dice-emoji'),
      diceResult:           qs('#dice-result'),

      // 历史
      historyList:       qs('#history-list'),
      newGameBtn:        qs('#new-game-btn'),

      // 结束层
      gameOverOverlay:   qs('#game-over-overlay'),
      gameOverIcon:      qs('#game-over-icon'),
      gameOverTitle:     qs('#game-over-title'),
      gameOverDetails:   qs('#game-over-details'),
      restartBtn:        qs('#restart-btn'),
    };
  }

  /* ---- 事件绑定 ---- */
  _bindEvents() {
    // 说明面板折叠
    this.els.infoToggle.addEventListener('click', () => this._toggleInfo());

    // 设置屏幕：卡片选择
    this.els.vCards.forEach(card => {
      card.addEventListener('click', () => this._selectV(card));
    });
    this.els.modeCards.forEach(card => {
      card.addEventListener('click', () => this._selectMode(card));
    });

    // 开始按钮
    this.els.startBtn.addEventListener('click', () => this._onStart());

    // 玩家出价
    this.els.submitOfferBtn.addEventListener('click', () => this._onSubmitOffer());
    this.els.offerInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') this._onSubmitOffer();
    });

    // 玩家决策
    this.els.acceptBtn.addEventListener('click', () => this._onAccept());
    this.els.rejectBtn.addEventListener('click', () => this._onReject());

    // 破裂
    this.els.breakdownBtn.addEventListener('click', () => this._showBreakdownConfirm());
    this.els.breakdownConfirmYes.addEventListener('click', () => this._onBreakdown());
    this.els.breakdownConfirmNo.addEventListener('click', () => this._hideBreakdownConfirm());

    // 掷骰子
    this.els.rollBtn.addEventListener('click', () => this._onRollDice());

    // 重新开始
    this.els.restartBtn.addEventListener('click', () => this._onRestart());
    this.els.newGameBtn.addEventListener('click', () => this._onRestart());

    // 键盘快捷键（仅在游戏进行中）
    document.addEventListener('keydown', e => {
      if (this.game.state === GameState.PLAYER_DECIDE) {
        if (e.key === 'a' || e.key === 'A') { e.preventDefault(); this._onAccept(); }
        if (e.key === 'r' || e.key === 'R') { e.preventDefault(); this._onReject(); }
        if (e.key === 'b' || e.key === 'B') { e.preventDefault(); this._showBreakdownConfirm(); }
      }
      if (this.game.state === GameState.PLAYER_PROPOSE && (e.key === 'Escape')) {
        this.els.offerInput.blur();
      }
    });

    // 关闭破裂确认的 Escape 键
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') this._hideBreakdownConfirm();
    });
  }

  /* ---- 设置屏幕：选择金额 V ---- */
  _selectV(card) {
    this.els.vCards.forEach(c => c.classList.remove('selected'));
    card.classList.add('selected');
    card.querySelector('input[type="radio"]').checked = true;
    this._checkSetupReady();
  }

  /* ---- 设置屏幕：选择难度模式 ---- */
  _selectMode(card) {
    this.els.modeCards.forEach(c => c.classList.remove('selected'));
    card.classList.add('selected');
    card.querySelector('input[type="radio"]').checked = true;
    this._checkSetupReady();
  }

  /* ---- 检查是否可以选择开始 ---- */
  _checkSetupReady() {
    const vSelected = document.querySelector('input[name="v-option"]:checked');
    const modeSelected = document.querySelector('input[name="mode-option"]:checked');

    if (vSelected && modeSelected) {
      this.els.startBtn.disabled = false;
      this.els.setupHint.textContent = '准备好了，开始博弈吧！';
    } else {
      this.els.startBtn.disabled = true;
      const missing = [];
      if (!vSelected) missing.push('金额');
      if (!modeSelected) missing.push('难度模式');
      this.els.setupHint.textContent = `请先选择${missing.join('和')}`;
    }
  }

  /* ---- 开始游戏 ---- */
  _onStart() {
    const vRadio = document.querySelector('input[name="v-option"]:checked');
    const modeRadio = document.querySelector('input[name="mode-option"]:checked');
    if (!vRadio || !modeRadio) return;

    const V = parseInt(vRadio.value, 10);
    const modeId = parseInt(modeRadio.value, 10);

    this.game.init(V, modeId);
    this.game.startGame();
    this.render();
  }

  /* ---- 玩家出价 ---- */
  _onSubmitOffer() {
    const raw = this.els.offerInput.value.trim();
    if (raw === '') {
      this._showInputError('请输入一个金额');
      return;
    }

    const S = parseInt(raw, 10);
    if (isNaN(S)) {
      this._showInputError('请输入有效的整数');
      return;
    }
    if (S < 0 || S > this.game.playerPie(this.game.round)) {
      this._showInputError(`金额必须在 0 到 ¥${this.game.playerPie(this.game.round).toLocaleString()} 之间（你的当前有效值）`);
      return;
    }

    this._hideInputError();
    const result = this.game.playerPropose(S);
    if (result.error) {
      this._showInputError(result.error);
      return;
    }

    this.render();
  }

  /* ---- 玩家接受 ---- */
  _onAccept() {
    this.game.playerAccept();
    this.render();
  }

  /* ---- 玩家拒绝 ---- */
  _onReject() {
    this._hideBreakdownConfirm();
    this.game.playerReject();
    this.render();
  }

  /* ---- 破裂确认 ---- */
  _showBreakdownConfirm() {
    this.els.breakdownConfirm.classList.remove('hidden');
    this.els.breakdownBtn.classList.add('hidden');
  }

  _hideBreakdownConfirm() {
    this.els.breakdownConfirm.classList.add('hidden');
    this.els.breakdownBtn.classList.remove('hidden');
  }

  /* ---- 玩家选择破裂 ---- */
  _onBreakdown() {
    this._hideBreakdownConfirm();
    this.game.playerBreakdown();
    this.render();
  }

  /* ---- 重新开始 ---- */
  _onRestart() {
    this._hideThinking();
    this.game.restart();
    this.els.gameOverOverlay.classList.add('hidden');
    this.els.gameScreen.classList.add('hidden');
    this.els.diceArea.classList.add('hidden');
    this.els.setupScreen.classList.remove('hidden');
    // 重置选择
    this.els.vCards.forEach(c => c.classList.remove('selected'));
    this.els.modeCards.forEach(c => c.classList.remove('selected'));
    this.els.vRadios.forEach(r => r.checked = false);
    this.els.modeRadios.forEach(r => r.checked = false);
    this.els.startBtn.disabled = true;
    this.els.setupHint.textContent = '请先选择金额和难度模式';
    this._hideBreakdownConfirm();
    this.els.historyList.innerHTML = '<li class="history-empty">暂无记录，游戏即将开始…</li>';
  }

  /* ---- 输入错误处理 ---- */
  _showInputError(msg) {
    this.els.inputError.textContent = msg;
    this.els.inputError.classList.remove('hidden');
    this.els.offerInput.classList.add('input-invalid');
  }

  _hideInputError() {
    this.els.inputError.classList.add('hidden');
    this.els.offerInput.classList.remove('input-invalid');
  }

  // ── 渲染分发 ──
  render() {
    switch (this.game.state) {
      case GameState.SETUP:
        // 已经在设置屏幕，不需要做额外的
        break;

      case GameState.INITIALIZED:
        // 不应长时间停留在此状态
        break;

      case GameState.ROLLING:
        this._showGameScreen();
        this._updateInfoBar();
        this._renderRolling();
        break;

      case GameState.PLAYER_PROPOSE:
        this._showGameScreen();
        this._updateInfoBar();
        this._renderPlayerPropose();
        break;

      case GameState.COMPUTER_DECIDE:
        this._showGameScreen();
        this._updateInfoBar();
        this._renderComputerDecide();
        break;

      case GameState.COMPUTER_PROPOSE:
        this._showGameScreen();
        this._updateInfoBar();
        this._renderComputerPropose();
        break;

      case GameState.PLAYER_DECIDE:
        this._showGameScreen();
        this._updateInfoBar();
        this._renderPlayerDecide();
        break;

      case GameState.ACCEPTED:
      case GameState.BREAKDOWN:
        this._showGameScreen();
        this._updateInfoBar();
        this._renderGameOver();
        break;
    }
  }

  _showGameScreen() {
    this.els.setupScreen.classList.add('hidden');
    this.els.gameScreen.classList.remove('hidden');
  }

  // ── 信息栏 ──
  _updateInfoBar() {
    const g = this.game;
    const t = g.round;
    const pie = g.playerPie(t);
    const decayed = pie < g.V;

    this.els.roundNum.textContent = t + 1;

    // 有效饼展示（玩家视角）
    if (decayed) {
      const pct = ((pie / g.V) * 100).toFixed(0);
      this.els.vLabel.textContent = `你的有效值 (${pct}%)`;
      this.els.vDisplay.innerHTML = `<span class="eff-value">¥${pie.toLocaleString()}</span>
        <span class="face-value">名义 ¥${g.V.toLocaleString()} × δP^${t}</span>`;
      this.els.vDisplay.classList.add('decayed');
    } else {
      this.els.vLabel.textContent = '名义金额 V';
      this.els.vDisplay.textContent = `¥${g.V.toLocaleString()}`;
      this.els.vDisplay.classList.remove('decayed');
    }

    this.els.dpDisplay.textContent = g.deltaP.toFixed(3);
    this.els.turnDisplay.textContent = g.currentTurn === 'player' ? '玩家' : '电脑';

    // 玩家回合高亮
    if (g.currentTurn === 'player') {
      this.els.turnDisplay.classList.add('highlight');
    } else {
      this.els.turnDisplay.classList.remove('highlight');
    }

    // δC 显示
    if (g.mode.hideDeltaC) {
      this.els.dcDisplay.textContent = '???';
      this.els.dcLabel.innerHTML = '对手 δ<sub>C</sub>';
    } else {
      const dc = g.computer.getDeltaC(g.round);
      this.els.dcDisplay.textContent = dc.toFixed(3);
      if (g.mode.decayEnabled && g.round > 0) {
        const decayPct = ((dc / g.deltaC0) * 100).toFixed(0);
        this.els.dcLabel.innerHTML = `δ<sub>C</sub>(t) 衰减中 (${decayPct}%)`;
      } else if (g.mode.decayEnabled) {
        this.els.dcLabel.innerHTML = 'δ<sub>C</sub>(0) 初始';
      } else {
        this.els.dcLabel.innerHTML = '对手 δ<sub>C</sub>';
      }
    }

    // 模式说明条
    this._renderModeExplanation();
  }

  _renderModeExplanation() {
    const mode = this.game.mode;
    let text = '';
    switch (mode.id) {
      case 1:
        text = '📋 明牌模式 — 双方 δ 公开且恒定不变';
        break;
      case 2:
        text = '🤫 耐心的对手 — 你不知道对手的耐心程度，但它始终如一';
        break;
      case 3:
        text = `😤 暴躁的电脑 — δC 每回合衰减，衰减系数 k = ${this.game.computer.k.toFixed(2)}`;
        break;
    }
    this.els.modeExplanation.textContent = text;
  }

  // ── 掷骰子界面 ──
  _renderRolling() {
    this.els.statusMessage.textContent = '点击骰子来决定谁先手！';
    this.els.playerInputArea.classList.add('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this.els.computerThinking.classList.add('hidden');
    this._hideBreakdownConfirm();

    this.els.diceArea.classList.remove('hidden');
    this.els.rollBtn.disabled = false;
    this.els.diceResult.classList.add('hidden');
    this.els.diceEmoji.textContent = '🎲';
    this.els.diceEmoji.classList.remove('rolling', 'rolled-player', 'rolled-computer');
    this._renderHistory();
  }

  _onRollDice() {
    if (this.game.state !== GameState.ROLLING) return;
    this.els.rollBtn.disabled = true;

    // 骰子动画
    const faces = ['⚀', '⚁', '⚂', '⚃', '⚄', '⚅'];
    let i = 0;
    this.els.diceEmoji.classList.add('rolling');

    const animInterval = setInterval(() => {
      this.els.diceEmoji.textContent = faces[i % 6];
      i++;
    }, 80);

    // 1.5 秒后揭晓结果
    setTimeout(() => {
      clearInterval(animInterval);
      const firstMover = this.game.rollDice();

      this.els.diceEmoji.classList.remove('rolling');
      if (firstMover === 'player') {
        this.els.diceEmoji.textContent = '⚄';  // 大点
        this.els.diceEmoji.classList.add('rolled-player');
        this.els.diceResult.innerHTML = '🎉 <strong>你先手！</strong>';
        this.els.diceResult.className = 'dice-result result-player';
      } else {
        this.els.diceEmoji.textContent = '⚀';  // 小点
        this.els.diceEmoji.classList.add('rolled-computer');
        this.els.diceResult.innerHTML = '🤖 <strong>电脑先手</strong>';
        this.els.diceResult.className = 'dice-result result-computer';
      }
      this.els.diceResult.classList.remove('hidden');

      // 短暂展示结果后进入游戏
      setTimeout(() => {
        this.els.diceArea.classList.add('hidden');
        this.render();
      }, 1200);
    }, 1500);
  }

  // ── 玩家出价界面 ──
  _renderPlayerPropose() {
    const pie = this.game.playerPie(this.game.round);
    this.els.statusMessage.textContent = '轮到你了：请输入你希望保留的金额（单位：对你现值）';
    this.els.playerInputArea.classList.remove('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this._hideThinking();
    this._hideBreakdownConfirm();

    this.els.offerInput.max = pie;
    this.els.offerInput.value = '';
    this.els.offerInput.focus();
    if (this.game.round > 0) {
      this.els.offerHint.innerHTML = `输入 0 到 <strong>¥${pie.toLocaleString()}</strong> 之间的整数` +
        `<br><small style="color:var(--color-text-muted)">（你对 ¥${this.game.V.toLocaleString()} 名义金额的现值，已折现 ${this.game.round} 轮）</small>`;
    } else {
      this.els.offerHint.textContent = `输入 0 到 ${pie.toLocaleString()} 之间的整数`;
    }
    this._hideInputError();
    this._renderHistory();
  }

  // ── 电脑决策界面（带思考动画）──
  _renderComputerDecide() {
    this.els.statusMessage.textContent = '电脑正在评估你的提议…';
    this.els.playerInputArea.classList.add('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this.els.computerThinking.classList.remove('hidden');
    this.els.computerThinking.classList.add('active');
    this.els.thinkingText.textContent = '电脑正在思考';
    this._renderHistory();

    // 延迟后评估结果
    this._clearThinkingTimer();
    this._thinkingTimer = setTimeout(() => {
      if (this.game.state === GameState.COMPUTER_DECIDE) {
        this.game.resolveComputerDecision();
        this.render();
      }
    }, 900 + Math.random() * 600);  // 0.9-1.5s 随机等待
  }

  // ── 电脑出价界面（带思考动画）──
  _renderComputerPropose() {
    this.els.statusMessage.textContent = '电脑正在准备反提议…';
    this.els.playerInputArea.classList.add('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this.els.computerThinking.classList.remove('hidden');
    this.els.computerThinking.classList.add('active');
    this.els.thinkingText.textContent = '电脑正在思考';
    this._renderHistory();

    // 延迟后生成电脑出价
    this._clearThinkingTimer();
    this._thinkingTimer = setTimeout(() => {
      if (this.game.state === GameState.COMPUTER_PROPOSE) {
        const offer = this.game.computerPropose();
        // 模式三：电脑可能在出价前破裂
        if (offer === null) {
          this.render();
        } else {
          this.render();
        }
      }
    }, 1000 + Math.random() * 800);  // 1-1.8s 随机等待
  }

  // ── 玩家决策界面 ──
  _renderPlayerDecide() {
    const offer = this.game.lastComputerOffer;
    this._hideThinking();
    this.els.computerOfferSection.classList.remove('hidden');
    this.els.playerDecisionArea.classList.remove('hidden');
    this.els.playerInputArea.classList.add('hidden');

    // 展示玩家有效值（对玩家现值）
    this.els.computerOfferToPlayer.textContent = `¥${offer.playerGetsEff.toLocaleString()}`;
    this.els.computerKeeps.textContent = `¥${offer.computerKeepsEff.toLocaleString()}（对你现值）`;
    this.els.statusMessage.textContent = '电脑提出了反提议，请做出决定（键盘: A 接受 / R 拒绝 / B 破裂）';
    this.els.splitBar.innerHTML = `
      <div class="split-player" style="width:${((offer.playerGetsEff / this.game.playerPie(this.game.round)) * 100).toFixed(1)}%">
        👤 ¥${offer.playerGetsEff.toLocaleString()}
      </div>
      <div class="split-computer" style="width:${((offer.computerKeepsEff / this.game.playerPie(this.game.round)) * 100).toFixed(1)}%">
        🤖 ¥${offer.computerKeepsEff.toLocaleString()}
      </div>
    `;
    this._renderHistory();
    this._hideBreakdownConfirm();
  }

  // ── 游戏结束 ──
  _renderGameOver() {
    this._hideThinking();
    this.els.playerInputArea.classList.add('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this._hideBreakdownConfirm();

    const r = this.game.result;
    const g = this.game;
    const wasDiscounted = g.round > 0;
    if (r.outcome === 'accepted') {
      const rating = g.getRating();
      this.els.gameOverIcon.textContent = rating.emoji;
      this.els.gameOverTitle.textContent = `达成协议！— ${rating.title}`;
      let extraInfo = '';
      if (wasDiscounted) {
        const effPct = ((r.playerGetsEff / g.V) * 100).toFixed(1);
        extraInfo = `<p style="color:var(--color-text-muted);font-size:0.85rem;margin-top:var(--space-xs)">
          你获得 ¥${r.playerGetsEff.toLocaleString()}（对你现值）＝ 名义 ¥${r.playerGetsNom.toLocaleString()}，对 ¥${g.V.toLocaleString()} 面额的 ${effPct}%</p>`;
      } else {
        extraInfo = `<p style="color:var(--color-text-muted);font-size:0.85rem;margin-top:var(--space-xs)">
          首轮成交，无折现</p>`;
      }
      this.els.gameOverDetails.innerHTML = `
        <p>你获得：<span class="amount">¥${r.playerGetsEff.toLocaleString()}</span>（对你现值）</p>
        <p>电脑获得：名义 <span class="amount">¥${r.computerGetsNom.toLocaleString()}</span></p>
        ${extraInfo}
        <div class="rating-card">
          <span class="rating-emoji">${rating.emoji}</span>
          <div class="rating-info">
            <span class="rating-tier tier-${rating.tier}">${rating.title}</span>
            <span class="rating-comment">${rating.comment}</span>
            <span class="rating-ratio">讲价率 ${(rating.ratio * 100).toFixed(1)}%（实得 vs 最高稳态 ¥${g.playerMaxSteady.toFixed(0)}）</span>
          </div>
        </div>
        <p style="color:var(--color-text-muted);margin-top:var(--space-sm)">总回合数：${r.rounds}</p>
      `;
      this.els.statusMessage.textContent = '协议达成！双方分账完毕。';
    } else {
      this.els.gameOverIcon.textContent = '💥';
      this.els.gameOverTitle.textContent = '谈判破裂';
      let extraInfo = '';
      if (wasDiscounted) {
        extraInfo = `<p style="color:var(--color-text-muted);font-size:0.85rem;margin-top:var(--space-xs)">
          折现了 ${g.round} 轮后破裂，双方一无所获</p>`;
      }
      this.els.gameOverDetails.innerHTML = `
        <p style="color:var(--color-danger)">双方均一无所获</p>
        ${extraInfo}
        <p style="color:var(--color-text-muted);margin-top:var(--space-sm)">总回合数：${r.rounds}</p>
      `;
      this.els.statusMessage.textContent = '谈判破裂，双方都得不到钱。';
    }

    this._renderHistory();
    this._addHistoryResult(r.outcome);

    this.els.gameOverOverlay.classList.remove('hidden');
  }

  _addHistoryResult(outcome) {
    const type = outcome === 'accepted'
      ? 'game_result_accept'
      : 'game_result_breakdown';
    const detail = outcome === 'accepted'
      ? `🎉 游戏结束 — 协议达成`
      : `💥 游戏结束 — 谈判破裂`;

    // 避免重复添加
    const exists = this.game.history.getAll().some(e => e.type.startsWith('game_result'));
    if (!exists) {
      this.game.history.addEntry({ round: this.game.round, type, detail });
    }
    this._renderHistory();
  }

  // ── 历史记录渲染 ──
  _renderHistory() {
    this.els.historyList.innerHTML = '';
    const entries = this.game.history.getAll();

    if (entries.length === 0) {
      this.els.historyList.innerHTML = '<li class="history-empty">暂无记录</li>';
      return;
    }

    entries.forEach(entry => {
      const li = document.createElement('li');
      li.className = `history-entry history-${entry.type}`;
      li.innerHTML = `<span class="round-badge">R${entry.round + 1}</span>${entry.detail}`;
      this.els.historyList.appendChild(li);
    });

    // 滚动到底部
    this.els.historyList.scrollTop = this.els.historyList.scrollHeight;
  }
}

// ────────────────────────────────────────
// 第六部分：启动
// ────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  const game = new BargainingGame();
  const ui = new UIManager(game);
  // 初始渲染
  ui.render();
});

console.log('讨价还价博弈游戏已加载 — 准备就绪');
