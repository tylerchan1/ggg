import { client, myClasses, teacherSession, teacherSignIn, teacherSignOut } from '../backend.js';
import { roles } from './roles.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const entryKey = 'policy2030-entry';
const classCode = /^[A-F0-9]{8}$/;
let busy = false;

function status(message = '', retry) {
  $('status').textContent = message;
  $('retry').hidden = !retry;
  $('retry').onclick = retry || null;
}

function failure(error, retry) {
  const messages = {
    'permission-denied': '수업 코드, 교사 권한 또는 Firestore 규칙을 확인하세요.',
    'auth/operation-not-allowed': 'Firebase에서 익명 인증이 사용 설정되어 있는지 확인하세요.',
    'auth/invalid-credential': '교사 이메일과 비밀번호를 확인하세요.',
    'auth/network-request-failed': '인증 서버에 연결할 수 없습니다. 인터넷 연결을 확인하세요.',
    unavailable: '수업 서버에 연결할 수 없습니다. 인터넷 연결을 확인하세요.',
  };
  const loading = error instanceof TypeError && /module|fetch/i.test(error.message);
  status(messages[error.code] || (loading
    ? 'Firebase 모듈을 불러오지 못했습니다. 인터넷 연결을 확인하세요.'
    : error.message || '연결 오류가 발생했습니다.'), retry);
}

async function action(element, work, retry) {
  if (busy) return;
  busy = true;
  if (element) element.disabled = true;
  status();
  try {
    await work();
    return true;
  } catch (error) {
    failure(error, retry);
    return false;
  } finally {
    busy = false;
    if (element) element.disabled = false;
  }
}

function card(tag, title, details, color, image) {
  const node = document.createElement(tag);
  node.style.setProperty('--accent', color);
  if (image) {
    const portrait = new Image();
    portrait.src = image;
    portrait.alt = '';
    portrait.addEventListener('error', () => portrait.remove(), { once: true });
    node.append(portrait);
  }
  const heading = document.createElement('strong');
  heading.textContent = title;
  node.append(heading);
  for (const detail of details) {
    const text = document.createElement('span');
    text.textContent = detail;
    node.append(text);
  }
  return node;
}

function showStage(stage, identity = '') {
  const stages = ['join', 'roles', 'tokens', 'done'];
  const changed = $(stage).hidden;
  stages.forEach((id, index) => {
    $(id).hidden = id !== stage;
    const step = $('steps').children[index];
    if (id === stage) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  });
  $('identity').textContent = identity;
  if (changed) {
    const heading = $(stage).querySelector('h2');
    heading.tabIndex = -1;
    heading.focus();
  }
}

function classroom({ db, firestore }, code) {
  const path = ['classes', code];
  return {
    members: db.collection(firestore, ...path, 'policyMembers'),
    slots: team => db.collection(firestore, ...path, 'policyTeams', team, 'roles'),
  };
}

async function studentClient() {
  const conn = await client('policy2030');
  if (!conn.auth.currentUser) {
    await conn.authApi.setPersistence(conn.auth, conn.authApi.browserSessionPersistence);
    await conn.authApi.signInAnonymously(conn.auth);
  }
  if (!conn.auth.currentUser.isAnonymous) throw new Error('학생 인증을 확인하세요.');
  return conn;
}

let entry;
let stop = () => {};
const form = $('joinForm');
const switchButton = $('switchStudent');

function forget() {
  stop();
  entry = undefined;
  sessionStorage.removeItem(entryKey);
  switchButton.hidden = true;
  showStage('join');
}

async function join(resuming = false) {
  const { code, team, name } = entry;
  const conn = await studentClient();
  const { db, firestore, auth } = conn;
  const uid = auth.currentUser.uid;
  const { members, slots } = classroom(conn, code);
  const member = db.doc(members, uid);
  // The draft belongs to a specific enrollment, including after a teacher reset.
  let draftKey;
  let selected = [];
  let current;
  let occupied = new Set();
  let serverReady = false;
  let watchingTeam;
  let stopSlots;
  let stopMember;
  stop();
  const retry = () => action(null, () => join(true), retry);
  stop = () => {
    stopSlots?.();
    stopMember?.();
  };

  const existing = await db.runTransaction(firestore, async tx => {
    const snapshot = await tx.get(member);
    if (snapshot.exists()) return snapshot.data();
    if (resuming) return null;
    const data = { team, name, role: null, tokens: [] };
    tx.set(member, { ...data, joinedAt: db.serverTimestamp() });
    return data;
  });
  if (!existing) {
    forget();
    status('참여 기록이 초기화되었습니다. 팀 번호와 이름을 확인한 뒤 다시 입장하세요.');
    return;
  }
  sessionStorage.setItem(entryKey, JSON.stringify({ code, team: existing.team, name: existing.name }));
  switchButton.hidden = false;

  function drawRoles() {
    $('roleList').replaceChildren(...Object.entries(roles).map(([id, role]) => {
      const label = occupied.has(id) ? '팀원이 선택함' : serverReady ? '선택 가능' : '선택 현황 확인 중';
      const button = card('button', role.name, [role.value, role.intro, role.mission, label], role.color, role.image);
      button.className = 'role';
      button.disabled = !serverReady || occupied.has(id);
      button.onclick = async () => {
        await action(button, () => db.runTransaction(firestore, async tx => {
          const snapshot = await tx.get(member);
          const data = snapshot.data();
          if (!data || data.team !== watchingTeam) throw new Error('참여 기록이 초기화되었습니다.');
          if (data.role) return;
          const slot = db.doc(slots(data.team), id);
          if ((await tx.get(slot)).exists()) throw new Error('다른 팀원이 먼저 선택했습니다. 다른 역할을 선택하세요.');
          tx.set(slot, { uid });
          tx.update(member, { role: id });
        }));
        drawRoles();
      };
      return button;
    }));
  }

  function drawTokens() {
    const role = roles[current.role];
    $('count').textContent = selected.length + '/2';
    $('confirm').disabled = selected.length !== 2;
    role.tokens.forEach((_, index) => {
      const button = $('tokenList').children[index];
      button.classList.toggle('selected', selected.includes(index));
      button.setAttribute('aria-pressed', String(selected.includes(index)));
    });
  }

  function update(data) {
    if (!data) {
      if (draftKey) sessionStorage.removeItem(draftKey);
      forget();
      status('교사가 참여 기록을 초기화했습니다. 다시 입장하세요.');
      return;
    }
    const previousRole = current?.role;
    current = data;
    const role = roles[data.role];
    const identity = [data.team + '팀', data.name, role?.name].filter(Boolean).join(' · ');
    if (!role) {
      showStage('roles', identity);
      if (watchingTeam !== data.team) {
        stopSlots?.();
        watchingTeam = data.team;
        stopSlots = db.onSnapshot(slots(data.team), { includeMetadataChanges: true }, snapshot => {
          serverReady = !snapshot.metadata.fromCache;
          occupied = new Set(snapshot.docs.map(item => item.id));
          drawRoles();
        }, error => failure(error, retry));
      }
      drawRoles();
      return;
    }
    stopSlots?.();
    if (data.tokens.length === 2) {
      if (draftKey) sessionStorage.removeItem(draftKey);
      $('finalList').replaceChildren(...data.tokens.map(index => {
        const [name, desc] = role.tokens[index];
        const item = card('div', name, [desc], role.color);
        item.className = 'token';
        return item;
      }));
      showStage('done', identity);
      return;
    }
    if (previousRole !== data.role) {
      draftKey = [entryKey, code, uid, data.role, data.joinedAt?.toMillis()].join(':');
      selected = JSON.parse(sessionStorage.getItem(draftKey) || '[]');
      $('tokenList').replaceChildren(...role.tokens.map(([name, desc], index) => {
        const button = card('button', name, [desc], role.color);
        button.className = 'token';
        button.onclick = () => {
          if (busy) return;
          const pos = selected.indexOf(index);
          if (pos >= 0) selected.splice(pos, 1);
          else if (selected.length < 2) selected.push(index);
          else {
            status('두 개만 선택할 수 있습니다. 다른 기술을 먼저 해제하세요.');
            return;
          }
          status();
          sessionStorage.setItem(draftKey, JSON.stringify(selected));
          drawTokens();
        };
        return button;
      }));
    }
    showStage('tokens', identity);
    drawTokens();
  }

  $('confirm').onclick = async () => {
    if (selected.length !== 2) return;
    await action($('confirm'), () => db.runTransaction(firestore, async tx => {
      const data = (await tx.get(member)).data();
      if (!data || data.role !== current.role || !data.joinedAt.isEqual(current.joinedAt)) {
        throw new Error('참여 기록이 변경되었습니다. 다시 입장하세요.');
      }
      if (data.tokens.length !== 2) tx.update(member, { tokens: [...selected] });
    }));
    drawTokens();
  };

  // Use the server timestamp before restoring a draft or enabling final submission.
  if (!existing.role) update(existing);
  stopMember = db.onSnapshot(member, { includeMetadataChanges: true }, snapshot => {
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
    update(snapshot.data());
  }, error => failure(error, retry));
}

function mountStudent() {
  const urlCode = (params.get('code') || '').trim().toUpperCase();
  $('code').value = urlCode;
  function fill(saved) {
    $('code').value = saved.code;
    $('team').value = saved.team;
    $('name').value = saved.name;
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    entry = { code: $('code').value.trim().toUpperCase(), team: String(Number($('team').value)), name: $('name').value.trim() };
    if (!entry.name) return status('이름 또는 별칭을 입력하세요.');
    const submit = () => action(form.querySelector('button'), () => join(), submit);
    submit();
  };
  switchButton.onclick = () => action(switchButton, async () => {
    const code = entry?.code || urlCode;
    const { auth, authApi } = await client('policy2030');
    await authApi.signOut(auth);
    forget();
    form.reset();
    $('code').value = code;
  });
  const saved = JSON.parse(sessionStorage.getItem(entryKey) || 'null');
  if (saved && classCode.test(saved.code) && (!urlCode || saved.code === urlCode)) {
    fill(saved);
    entry = saved;
    const resume = () => action(form.querySelector('button'), () => join(true), resume);
    resume();
  }
}

async function mountTeacher() {
  $('student').hidden = true;
  $('steps').hidden = true;
  $('teacher').hidden = false;
  const login = $('teacherLogin');
  let unsubscribe;

  async function dashboard() {
    const classes = await myClasses();
    const conn = await client('teacher');
    const { db, firestore } = conn;
    const list = $('classList');
    list.replaceChildren(...classes.map(({ code, createdAt }) =>
      new Option(code + ' · ' + new Date(createdAt).toLocaleDateString('ko-KR'), code)));
    login.hidden = true;
    $('teacherPanel').hidden = false;
    $('logout').onclick = () => action($('logout'), async () => {
      await teacherSignOut();
      unsubscribe?.();
      $('teacherPanel').hidden = true;
      $('teams').replaceChildren();
      login.hidden = false;
    });
    $('studentLink').hidden = !classes.length;
    if (!classes.length) {
      const link = document.createElement('a');
      link.href = '../?teacher';
      link.textContent = 'RE:EDUCATION 교사 메뉴';
      $('total').replaceChildren(link, '에서 수업을 만든 뒤 이 페이지를 새로고침하세요.');
      return;
    }

    function watch() {
      unsubscribe?.();
      $('teams').replaceChildren();
      $('total').textContent = '참여 현황을 불러오는 중입니다.';
      const code = list.value;
      $('studentLink').href = './?code=' + code;
      const { members, slots } = classroom(conn, code);

      function reset(button, item, student) {
        if (!window.confirm(student.name + ' 학생의 참여 기록을 초기화할까요?')) return;
        action(button, () => db.runTransaction(firestore, async tx => {
          const data = (await tx.get(item.ref)).data();
          if (!data || !data.joinedAt.isEqual(student.joinedAt)) return;
          if (data.role) {
            const slot = db.doc(slots(data.team), data.role);
            if ((await tx.get(slot)).data()?.uid === item.id) tx.delete(slot);
          }
          tx.delete(item.ref);
        }));
      }

      unsubscribe = db.onSnapshot(members, { includeMetadataChanges: true }, snapshot => {
        $('total').textContent = '참여 학생 ' + snapshot.size + '명' +
          (snapshot.metadata.fromCache ? ' · 마지막으로 불러온 현황' : '');
        const groups = new Map();
        for (const item of snapshot.docs) {
          const team = item.data().team;
          if (!groups.has(team)) groups.set(team, []);
          groups.get(team).push(item);
        }
        const teams = [...groups.keys()].sort((a, b) => Number(a) - Number(b));
        $('teams').replaceChildren(...teams.map(team => {
          const article = document.createElement('article');
          const title = document.createElement('h3');
          title.textContent = team + '팀 · ' + groups.get(team).length + '명';
          const students = document.createElement('ul');
          for (const item of groups.get(team)) {
            const student = item.data();
            const role = roles[student.role];
            const li = document.createElement('li');
            const text = student.tokens.map(index => role.tokens[index][0]).join(', ') || '기술 선택 미완료';
            li.textContent = student.name + ' · ' + (role?.name || '역할 선택 전') + ' · ' + text;
            const button = document.createElement('button');
            button.className = 'secondary';
            button.textContent = '초기화';
            button.setAttribute('aria-label', student.name + ' 참여 초기화');
            button.onclick = () => reset(button, item, student);
            li.append(document.createElement('br'), button);
            students.append(li);
          }
          article.append(title, students);
          return article;
        }));
      }, error => failure(error, watch));
    }

    list.onchange = watch;
    watch();
  }

  login.onsubmit = event => {
    event.preventDefault();
    action(login.querySelector('button'), async () => {
      await teacherSignIn($('email').value.trim(), $('password').value);
      $('password').value = '';
      await dashboard();
    });
  };
  if (await teacherSession()) await dashboard();
}

window.addEventListener('offline', () => status('인터넷 연결이 끊겼습니다. 연결이 복구되면 다시 시도하세요.'));
window.addEventListener('online', () => status());
if (params.has('teacher')) {
  mountTeacher().catch(error => failure(error, () => location.reload()));
} else {
  mountStudent();
}
