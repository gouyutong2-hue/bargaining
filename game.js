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

    // 破裂判断
    if (vc < BREAKDOWN_THRESHOLD * vc0) {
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
    this.V = null;
    this.deltaP = null;
    this.deltaC0 = null;
    this.mode = null;
    this.computer = null;
    this.firstMover = null;
    this.currentTurn = null;
    this.round = 0;
    this.lastComputerOffer = null;
    this.result = null;
    this.history = new HistoryLogger();
  }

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
    this.firstMover = Math.random() < 0.5 ? 'player' : 'computer';
    this.round = 0;
    this.history.clear();
    this.result = null;
    this.lastComputerOffer = null;

    this.state = GameState.INITIALIZED;
  }

  /** 开始游戏 —— 确定先手并进入第一个回合 */
  startGame() {
    if (this.state !== GameState.INITIALIZED) {
      throw new Error('游戏尚未初始化');
    }

    if (this.firstMover === 'player') {
      this.currentTurn = 'player';
      this.state = GameState.PLAYER_PROPOSE;
    } else {
      this.currentTurn = 'computer';
      this.state = GameState.COMPUTER_PROPOSE;
    }
  }

  /** 玩家出价 */
  playerPropose(S) {
    if (this.state !== GameState.PLAYER_PROPOSE) return null;
    if (S < 0 || S > this.V) {
      return { error: `金额必须在 0 到 ${this.V.toLocaleString()} 之间` };
    }

    this.history.addEntry({
      round: this.round,
      type: 'player_offer',
      detail: `玩家提议保留 ${S.toLocaleString()}，给电脑 ${(this.V - S).toLocaleString()}`,
    });

    this.state = GameState.COMPUTER_DECIDE;
    const result = this.computer.evaluateOffer(S, this.deltaP, this.V, this.round);

    this.history.addEntry({
      round: this.round,
      type: 'computer_response',
      detail: `VC(${this.round}) = ${result.vc.toFixed(2)} — 电脑${result.action === 'accept' ? '接受 ✓' : result.action === 'breakdown' ? '破裂 ✕' : '拒绝 →'}`,
    });

    if (result.action === 'accept') {
      this.result = {
        outcome: 'accepted',
        playerGets: S,
        computerGets: this.V - S,
        rounds: this.round + 1,
      };
      this.state = GameState.ACCEPTED;
    } else if (result.action === 'breakdown') {
      this.result = {
        outcome: 'breakdown',
        playerGets: 0,
        computerGets: 0,
        rounds: this.round + 1,
      };
      this.state = GameState.BREAKDOWN;
    } else {
      this.currentTurn = 'computer';
      this.round++;
      this.state = GameState.COMPUTER_PROPOSE;
    }

    return result;
  }

  /** 电脑生成反出价 —— 进入 PLAYER_DECIDE */
  computerPropose() {
    const offer = this.computer.generateOffer(this.deltaP, this.V, this.round);
    this.lastComputerOffer = offer;

    // 模式二不暴露 deltaC
    const dcStr = this.mode.hideDeltaC ? '???' : offer.deltaC.toFixed(3);
    this.history.addEntry({
      round: this.round,
      type: 'computer_offer',
      detail: `电脑出价：自己保留 ${offer.computerKeeps.toLocaleString()}，给玩家 ${offer.playerGets.toLocaleString()} (δC=${dcStr})`,
    });

    this.state = GameState.PLAYER_DECIDE;
    return offer;
  }

  /** 玩家接受电脑的出价 */
  playerAccept() {
    if (this.state !== GameState.PLAYER_DECIDE) return null;

    this.history.addEntry({
      round: this.round,
      type: 'player_response',
      detail: '玩家接受提议 ✓',
    });

    this.result = {
      outcome: 'accepted',
      playerGets: this.lastComputerOffer.playerGets,
      computerGets: this.lastComputerOffer.computerKeeps,
      rounds: this.round + 1,
    };
    this.state = GameState.ACCEPTED;
    return this.result;
  }

  /** 玩家拒绝电脑的出价 —— 进入下一轮 */
  playerReject() {
    if (this.state !== GameState.PLAYER_DECIDE) return null;

    this.history.addEntry({
      round: this.round,
      type: 'player_response',
      detail: '玩家拒绝，继续讨价还价 →',
    });

    this.currentTurn = 'player';
    this.round++;
    this.state = GameState.PLAYER_PROPOSE;
    return { action: 'reject' };
  }

  /** 玩家主动选择谈判破裂 */
  playerBreakdown() {
    if (this.state !== GameState.PLAYER_DECIDE) return null;

    this.history.addEntry({
      round: this.round,
      type: 'player_response',
      detail: '玩家选择谈判破裂 ✕',
    });

    this.result = {
      outcome: 'breakdown',
      playerGets: 0,
      computerGets: 0,
      rounds: this.round + 1,
    };
    this.state = GameState.BREAKDOWN;
    return this.result;
  }

  /** 获取根据当前模式应该显示的参数 */
  getVisibleParams() {
    const params = {
      V: this.V,
      deltaP: this.deltaP,
      mode: this.mode,
      firstMover: this.firstMover,
      currentTurn: this.currentTurn,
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

  /** 重新开始 —— 回到设置 */
  restart() {
    this.state = GameState.SETUP;
    this.computer = null;
    this.history.clear();
    this.result = null;
    this.round = 0;
    this.lastComputerOffer = null;
    this.V = null;
    this.deltaP = null;
    this.deltaC0 = null;
    this.mode = null;
    this.firstMover = null;
    this.currentTurn = null;
  }

  /** 生成 [DELTA_MIN, DELTA_MAX] 之间的随机贴现因子 */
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
    this._cacheDOM();
    this._bindEvents();
  }

  /* ---- DOM 缓存 ---- */
  _cacheDOM() {
    const qs  = s => document.querySelector(s);
    const qsa = s => document.querySelectorAll(s);

    // 设置屏幕
    this.els = {
      setupScreen:     qs('#setup-screen'),
      gameScreen:      qs('#game-screen'),
      startBtn:        qs('#start-btn'),
      setupHint:       qs('#setup-hint'),
      vRadios:         qsa('input[name="v-option"]'),
      modeRadios:      qsa('input[name="mode-option"]'),
      vCards:          qsa('#v-options .radio-card'),
      modeCards:       qsa('#mode-options .radio-card'),

      // 信息栏
      roundNum:        qs('#round-num'),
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

    // 重新开始
    this.els.restartBtn.addEventListener('click', () => this._onRestart());
    this.els.newGameBtn.addEventListener('click', () => this._onRestart());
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
    if (S < 0 || S > this.game.V) {
      this._showInputError(`金额必须在 0 到 ${this.game.V.toLocaleString()} 之间`);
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
    this.game.restart();
    this.els.gameOverOverlay.classList.add('hidden');
    this.els.gameScreen.classList.add('hidden');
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
    const params = g.getVisibleParams();

    this.els.roundNum.textContent = g.round + 1;
    this.els.vDisplay.textContent = g.V.toLocaleString();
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
      // 模式二不显示 dc label 变化
    } else {
      const dc = g.computer.getDeltaC(g.round);
      this.els.dcDisplay.textContent = dc.toFixed(3);
      if (g.mode.decayEnabled) {
        this.els.dcLabel.innerHTML = 'δ<sub>C</sub>(t) 衰减中';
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

  // ── 玩家出价界面 ──
  _renderPlayerPropose() {
    this.els.statusMessage.textContent = '轮到你了：请输入你希望保留的金额';
    this.els.playerInputArea.classList.remove('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this.els.computerThinking.classList.add('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this._hideBreakdownConfirm();

    this.els.offerInput.max = this.game.V;
    this.els.offerInput.value = '';
    this.els.offerInput.focus();
    this.els.offerHint.textContent = `输入 0 到 ${this.game.V.toLocaleString()} 之间的整数`;
    this._hideInputError();
    this._renderHistory();
  }

  // ── 电脑决策界面（带思考动画） ──
  _renderComputerDecide() {
    this.els.statusMessage.textContent = '电脑正在评估你的提议…';
    this.els.playerInputArea.classList.add('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this.els.computerThinking.classList.remove('hidden');
    this.els.thinkingText.textContent = '电脑正在思考';

    // 模拟思考延迟，然后推进到下一步
    const nextState = this.game.state;
    setTimeout(() => {
      // 如果游戏已经因为某种原因变了状态，不再继续
      if (this.game.state === GameState.COMPUTER_DECIDE) {
        // 实际上 computer decision 已经在 playerPropose 中完成了
        // 这里只需渲染后续状态
        this.render();
      }
    }, 800);
  }

  // ── 电脑出价界面 ──
  _renderComputerPropose() {
    this.els.statusMessage.textContent = '电脑正在准备反提议…';
    this.els.playerInputArea.classList.add('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this.els.computerThinking.classList.remove('hidden');
    this.els.thinkingText.textContent = '电脑正在思考';

    // 延迟后生成电脑出价
    setTimeout(() => {
      if (this.game.state === GameState.COMPUTER_PROPOSE) {
        this.game.computerPropose();
        this.render();
      }
    }, 1000);
  }

  // ── 玩家决策界面 ──
  _renderPlayerDecide() {
    const offer = this.game.lastComputerOffer;
    this.els.computerThinking.classList.add('hidden');
    this.els.computerOfferSection.classList.remove('hidden');
    this.els.playerDecisionArea.classList.remove('hidden');
    this.els.playerInputArea.classList.add('hidden');

    this.els.computerOfferToPlayer.textContent = `¥${offer.playerGets.toLocaleString()}`;
    this.els.computerKeeps.textContent = `¥${offer.computerKeeps.toLocaleString()}`;
    this.els.statusMessage.textContent = '电脑提出了反提议，请做出决定';
    this._renderSplitBar(offer.playerGets, offer.computerKeeps);
    this._renderHistory();
    this._hideBreakdownConfirm();
  }

  // ── 分账可视化条 ──
  _renderSplitBar(playerGets, computerGets) {
    const total = this.game.V;
    const playerPct = total > 0 ? (playerGets / total) * 100 : 50;
    this.els.splitBar.innerHTML = `
      <div class="split-player" style="width:${playerPct}%">
        👤 ¥${playerGets.toLocaleString()}
      </div>
      <div class="split-computer" style="width:${100 - playerPct}%">
        🤖 ¥${computerGets.toLocaleString()}
      </div>
    `;
  }

  // ── 游戏结束 ──
  _renderGameOver() {
    this.els.computerThinking.classList.add('hidden');
    this.els.playerInputArea.classList.add('hidden');
    this.els.playerDecisionArea.classList.add('hidden');
    this.els.computerOfferSection.classList.add('hidden');
    this._hideBreakdownConfirm();

    const r = this.game.result;
    if (r.outcome === 'accepted') {
      this.els.gameOverIcon.textContent = '🤝';
      this.els.gameOverTitle.textContent = '达成协议！';
      this.els.gameOverDetails.innerHTML = `
        <p>你获得：<span class="amount">¥${r.playerGets.toLocaleString()}</span></p>
        <p>电脑获得：<span class="amount">¥${r.computerGets.toLocaleString()}</span></p>
        <p style="color:var(--color-text-muted);margin-top:var(--space-sm)">总回合数：${r.rounds}</p>
      `;
      this.els.statusMessage.textContent = '协议达成！双方分账完毕。';
    } else {
      this.els.gameOverIcon.textContent = '💥';
      this.els.gameOverTitle.textContent = '谈判破裂';
      this.els.gameOverDetails.innerHTML = `
        <p style="color:var(--color-danger)">双方均一无所获</p>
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
