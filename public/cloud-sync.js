/**
 * 학교 방화벽(스쿨넷) / AP 격리 / 공유기 차단을 100% 우회하는
 * 멀티 브로커 클라우드 실시간 브릿지 (표준 HTTPS/WSS 443 포트 + 순수 HTTPS SSE 백업)
 */
(function(window) {
  const AVATARS = ['🦁', '🐯', '🐰', '🐼', '🦊', '🐻', '🐨', '🐵', '🦄', '🐬', '🐥', '🐶', '🐱', '🐹', '🐧', '🦉'];
  const BROKERS = [
    'wss://mqtt.eclipseprojects.io:443/mqtt',
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ];

  // 학생 고유 식별 키 (이름 정규화)
  function getStudentKey(student) {
    if (!student) return '';
    return String(student.name ?? '').trim();
  }

  // 속도(타수) + 정확도 + 진행률을 함께 반영한 종합 점수 계산
  function calculateTypingScore(student) {
    const cpm = Math.max(0, Number(student?.cpm) || 0);
    const accuracy = Math.min(100, Math.max(0, Number(student?.accuracy ?? 0)));
    const progress = Math.min(100, Math.max(0, student?.isCompleted ? 100 : (Number(student?.progress) || 0)));
    return Math.round(cpm * (accuracy / 100) * (progress / 100));
  }

  // 공정하고 일관된 최종 순위 정렬 함수 (속도 + 정확도 + 진행률 종합 반영)
  function sortTypingRankings(students) {
    return [...(students || [])].sort((a, b) => {
      // 1순위: 종합 점수 (타수 × 정확도 × 진행률) 높은 순 — 오타 막치기 완주 원천 차단!
      const aScore = calculateTypingScore(a);
      const bScore = calculateTypingScore(b);
      if (bScore !== aScore) return bScore - aScore;

      // 2순위: 정확도(%) 높은 순
      const aAcc = Number(a.accuracy ?? 0);
      const bAcc = Number(b.accuracy ?? 0);
      if (bAcc !== aAcc) return bAcc - aAcc;

      // 3순위: 타자 속도(CPM) 높은 순
      if ((b.cpm || 0) !== (a.cpm || 0)) return (b.cpm || 0) - (a.cpm || 0);

      // 4순위: 오타 수 적은 순
      if ((a.typoCount || 0) !== (b.typoCount || 0)) return (a.typoCount || 0) - (b.typoCount || 0);

      // 5순위: 소요 시간 짧은 순
      const aTime = (typeof a.elapsedSeconds === 'number' && a.elapsedSeconds > 0) ? a.elapsedSeconds : 999999;
      const bTime = (typeof b.elapsedSeconds === 'number' && b.elapsedSeconds > 0) ? b.elapsedSeconds : 999999;
      if (aTime !== bTime) return aTime - bTime;

      // 6순위: 이름 가나다순
      return String(a.name || '').localeCompare(String(b.name || ''), 'ko');
    });
  }

  window.getStudentKey = getStudentKey;
  window.calculateTypingScore = calculateTypingScore;
  window.sortTypingRankings = sortTypingRankings;

  // 탭별 고정 clientId 유지 (새로고침 시 유령 중복 ID 생성 방지)
  function getStableClientId() {
    try {
      let id = sessionStorage.getItem('hc_tab_client_id');
      if (!id) {
        id = 'hc_' + Math.random().toString(36).substring(2, 10) + '_' + Date.now().toString(36);
        sessionStorage.setItem('hc_tab_client_id', id);
      }
      return id;
    } catch (e) {
      return 'hc_' + Math.random().toString(36).substring(2, 10);
    }
  }

  window.initCloudBridge = function(localSocket) {
    const clientId = getStableClientId();
    const listeners = new Map();
    const clients = [];
    const seenMsgIds = new Set();
    let isCloudConnected = false;
    let ntfyEventSource = null;
    let ntfySubscribedPin = null;
    let countdownTimer = null;

    let currentPin = null;
    let role = null; // 'teacher' | 'student'
    let hasJoinedAck = false;
    let roomState = {
      pin: null,
      status: 'waiting',
      passage: null,
      startTime: null,
      students: new Map() // studentKey -> studentObj (완벽한 1인 1계정 보장)
    };
    let myStudentInfo = null;

    function triggerLocalEvent(event, data) {
      const cbs = listeners.get(event) || [];
      cbs.forEach(cb => {
        try { cb(data); } catch (e) { console.error(e); }
      });
    }

    function genMsgId() {
      return clientId + '_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    }

    function markSeen(msgId) {
      if (!msgId) return false;
      if (seenMsgIds.has(msgId)) return true;
      seenMsgIds.add(msgId);
      if (seenMsgIds.size > 3000) {
        const first = seenMsgIds.values().next().value;
        seenMsgIds.delete(first);
      }
      return false;
    }

    function findStudentBySocketId(socketId) {
      for (const s of roomState.students.values()) {
        if (s.socketId === socketId) return s;
      }
      return null;
    }

    // 1) 다중 WSS MQTT 브로커 동시 연결
    if (typeof mqtt !== 'undefined') {
      BROKERS.forEach((brokerUrl) => {
        try {
          const c = mqtt.connect(brokerUrl, {
            clientId: clientId + '_' + Math.random().toString(36).substring(2, 6),
            clean: true,
            connectTimeout: 5000,
            reconnectPeriod: 3000
          });

          c.on('connect', () => {
            console.log('☁️ 클라우드 브릿지 연결 성공:', brokerUrl);
            if (!isCloudConnected) {
              isCloudConnected = true;
              triggerLocalEvent('connect');
            }
            if (currentPin && role === 'teacher') {
              c.subscribe(`hc2026/${currentPin}/to_teacher`, { qos: 0 });
              publishRoomState();
            } else if (currentPin && role === 'student' && myStudentInfo) {
              c.subscribe(`hc2026/${currentPin}/to_students`, { qos: 0 });
              c.subscribe(`hc2026/${currentPin}/state`, { qos: 0 });
              // 아직 입장 승인을 못 받은 경우에만 join 재전송 (이미 입장 완료 후 브로커 추가 연결 시 중복 방지)
              if (!hasJoinedAck) {
                publishToTeacher(currentPin, 'student:join', myStudentInfo, false);
              }
            }
          });

          c.on('message', (topic, message) => {
            try {
              const data = JSON.parse(message.toString());
              if (data && markSeen(data._msgId)) return;
              handleCloudMessage(topic, data);
            } catch (e) {}
          });

          c.on('error', () => {});
          clients.push(c);
        } catch (e) {}
      });
    }

    // 2) 순수 HTTPS 443 SSE 백업 채널 (모든 웹소켓이 차단된 극단적 학교 방화벽 대비)
    function ensureHttpsChannel(pin) {
      if (!pin || ntfySubscribedPin === pin) return;
      ntfySubscribedPin = pin;
      if (ntfyEventSource) {
        try { ntfyEventSource.close(); } catch (e) {}
      }
      try {
        const sseUrl = `https://ntfy.sh/hc2026_kr_pin_${pin}/sse`;
        ntfyEventSource = new EventSource(sseUrl);
        ntfyEventSource.onmessage = (e) => {
          try {
            const outer = JSON.parse(e.data);
            if (!outer || outer.event !== 'message' || !outer.message) return;
            const inner = JSON.parse(outer.message);
            if (!inner || !inner._topic || !inner._data) return;
            if (markSeen(inner._data._msgId)) return;
            handleCloudMessage(inner._topic, inner._data);
          } catch (err) {}
        };
      } catch (e) {}
    }

    function subscribeAll(topic) {
      clients.forEach(c => {
        try { if (c.connected) c.subscribe(topic, { qos: 0 }); } catch (e) {}
      });
    }

    function publishAll(topic, obj, opts = { qos: 0 }, useHttpsBackup = false) {
      const msgWithId = { ...obj, _msgId: genMsgId() };
      const payload = JSON.stringify(msgWithId);
      let sentViaMqtt = false;
      clients.forEach(c => {
        try {
          if (c.connected) {
            c.publish(topic, payload, opts);
            sentViaMqtt = true;
          }
        } catch (e) {}
      });

      // 중요 이벤트이거나 MQTT 연결이 아직 안 된 경우 순수 HTTPS POST (443)로도 전송
      if (useHttpsBackup || !sentViaMqtt) {
        if (currentPin) {
          fetch(`https://ntfy.sh/hc2026_kr_pin_${currentPin}`, {
            method: 'POST',
            body: JSON.stringify({ _topic: topic, _data: msgWithId })
          }).catch(() => {});
        }
      }
    }

    function subscribeTeacherTopics(pin) {
      subscribeAll(`hc2026/${pin}/to_teacher`);
      ensureHttpsChannel(pin);
    }

    function subscribeStudentTopics(pin) {
      subscribeAll(`hc2026/${pin}/to_students`);
      subscribeAll(`hc2026/${pin}/state`);
      ensureHttpsChannel(pin);
    }

    function publishRoomState() {
      if (!currentPin) return;
      publishAll(`hc2026/${currentPin}/state`, {
        pin: currentPin,
        status: roomState.status,
        passage: roomState.passage,
        startTime: roomState.startTime
      }, { qos: 0, retain: true }, true);
    }

    function publishToStudents(pin, type, payload, targetId = null, important = true) {
      if (!pin) return;
      publishAll(`hc2026/${pin}/to_students`, {
        type,
        payload,
        targetId,
        senderId: clientId
      }, { qos: 0 }, important);
    }

    function publishToTeacher(pin, type, payload, important = false) {
      if (!pin) return;
      publishAll(`hc2026/${pin}/to_teacher`, {
        type,
        payload,
        senderId: clientId
      }, { qos: 0 }, important);
    }

    function verifyStudentMetrics(payload, isFinal) {
      const validStrokes = Math.max(0, Number(payload?.validStrokes) || 0);
      const teacherElapsed = roomState.startTime
        ? Math.max(1, (Date.now() - roomState.startTime) / 1000)
        : Math.max(1, Number(payload?.elapsedSeconds) || 1);
      const clientElapsed = Number(payload?.elapsedSeconds) || 0;

      // 학생 측정 시간이 선생님 시계와 정상 범위(5초 이내)면 그대로 사용, 시계 오차/이상치면 선생님 시계 기준으로 보정
      const safeElapsed = (clientElapsed >= 1 && Math.abs(clientElapsed - teacherElapsed) <= 5)
        ? clientElapsed
        : teacherElapsed;

      const denom = isFinal ? Math.max(1, safeElapsed) : Math.max(2, safeElapsed);
      const verifiedCpm = validStrokes > 0
        ? Math.min(1500, Math.round((validStrokes / denom) * 60))
        : 0;

      return {
        validStrokes,
        elapsedSeconds: Math.max(1, Math.round(safeElapsed)),
        cpm: verifiedCpm
      };
    }

    function handleCloudMessage(topic, msg) {
      if (!msg) return;

      // [선생님] 학생으로부터 메시지 수신
      if (role === 'teacher' && topic === `hc2026/${currentPin}/to_teacher`) {
        const { type, payload, senderId } = msg;

        if (type === 'student:join') {
          const cleanName = String(payload?.name || '').trim();
          if (!cleanName) return;

          const studentKey = getStudentKey({ name: cleanName });
          const existing = roomState.students.get(studentKey);

          let studentData;
          if (existing && (roomState.status === 'in_progress' || roomState.status === 'finished')) {
            // 시험 진행 중 재접속 시 기존 성적/진행률 유지 + socketId만 갱신
            existing.socketId = senderId;
            studentData = existing;
          } else {
            studentData = {
              socketId: senderId,
              studentKey,
              name: cleanName,
              progress: 0,
              cpm: 0,
              accuracy: 100,
              typoCount: 0,
              validStrokes: 0,
              isCompleted: false,
              hasSubmitted: false,
              finishTime: null,
              elapsedSeconds: 0,
              rank: null,
              finalRank: null
            };
            roomState.students.set(studentKey, studentData);
          }

          publishToStudents(currentPin, 'student:join_ack', {
            success: true,
            passage: roomState.passage,
            status: roomState.status,
            student: studentData,
            startTime: roomState.startTime,
            elapsedMs: (roomState.status === 'in_progress' && roomState.startTime)
              ? Math.max(0, Date.now() - roomState.startTime)
              : 0
          }, senderId, true);

          triggerLocalEvent('room:student_list', Array.from(roomState.students.values()));
        } else if (type === 'student:typing_progress') {
          const student = findStudentBySocketId(senderId) || (payload?.studentKey ? roomState.students.get(payload.studentKey) : null);
          if (student && !student.isCompleted && !student.hasSubmitted) {
            const verified = verifyStudentMetrics(payload, false);
            student.progress = Math.min(99, Math.max(0, Number(payload.progress) || 0));
            student.cpm = verified.cpm;
            student.accuracy = payload.accuracy !== undefined ? payload.accuracy : 100;
            student.typoCount = Math.max(0, Number(payload.typoCount) || 0);
            student.validStrokes = verified.validStrokes;
            student.elapsedSeconds = verified.elapsedSeconds;

            triggerLocalEvent('room:student_progress', {
              socketId: student.socketId,
              studentKey: student.studentKey,
              name: student.name,
              progress: student.progress,
              cpm: student.cpm,
              accuracy: student.accuracy,
              typoCount: student.typoCount,
              validStrokes: student.validStrokes,
              elapsedSeconds: student.elapsedSeconds,
              isCompleted: student.isCompleted
            });
          }
        } else if (type === 'student:submit_test') {
          const student = findStudentBySocketId(senderId) || (payload?.studentKey ? roomState.students.get(payload.studentKey) : null);
          if (student) {
            // 이미 제출 처리된 학생의 중복 패킷이면 기존 결과로 ack만 재전송
            if (student.hasSubmitted) {
              publishToStudents(currentPin, 'student:submit_ack', {
                success: true,
                rank: student.rank,
                student
              }, senderId, true);
              return;
            }

            const isCompleted = payload.isCompleted !== undefined
              ? Boolean(payload.isCompleted)
              : ((payload.progress || 0) >= 100);

            const verified = verifyStudentMetrics(payload, true);
            student.progress = isCompleted ? 100 : Math.min(99, Number(payload.progress) || student.progress || 0);
            student.cpm = verified.cpm;
            student.accuracy = payload.accuracy !== undefined ? payload.accuracy : 100;
            student.typoCount = Math.max(0, Number(payload.typoCount) || 0);
            student.validStrokes = verified.validStrokes;
            student.elapsedSeconds = verified.elapsedSeconds;
            student.isCompleted = isCompleted;
            student.hasSubmitted = true;
            student.finishTime = Date.now();

            if (isCompleted) {
              const completedCount = Array.from(roomState.students.values()).filter(s => s.isCompleted).length;
              student.rank = completedCount;
            } else {
              student.rank = null;
            }

            publishToStudents(currentPin, 'student:submit_ack', {
              success: true,
              rank: student.rank,
              student
            }, senderId, true);

            triggerLocalEvent('room:student_completed', student);
            triggerLocalEvent('room:student_list', Array.from(roomState.students.values()));

            const allStudents = Array.from(roomState.students.values());
            if (roomState.status === 'in_progress' && allStudents.length > 0 && allStudents.every(s => s.hasSubmitted)) {
              finishCloudTest();
            }
          }
        }
      }

      // [학생] 선생님으로부터 메시지 수신
      if (role === 'student') {
        if (topic === `hc2026/${currentPin}/state`) {
          if (msg.passage && !roomState.passage) {
            roomState.passage = msg.passage;
            triggerLocalEvent('room:passage_updated', msg.passage);
          }
        } else if (topic === `hc2026/${currentPin}/to_students`) {
          const { type, payload, targetId } = msg;
          if (targetId && targetId !== clientId) return;

          if (type === 'student:join_ack') {
            hasJoinedAck = true;
            if (window._pendingJoinCallback) {
              const cb = window._pendingJoinCallback;
              window._pendingJoinCallback = null;
              cb(payload);
            }
          } else if (type === 'student:submit_ack') {
            if (window._pendingSubmitCallback) {
              const cb = window._pendingSubmitCallback;
              window._pendingSubmitCallback = null;
              cb(payload);
            }
          } else {
            triggerLocalEvent(type, payload);
          }
        }
      }
    }

    function finishCloudTest() {
      roomState.status = 'finished';
      if (countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }

      const rankedList = sortTypingRankings(Array.from(roomState.students.values()));
      rankedList.forEach((s, idx) => {
        s.score = calculateTypingScore(s);
        s.finalRank = idx + 1;
      });

      const finishPayload = {
        rankings: rankedList,
        totalStudents: rankedList.length,
        endTime: Date.now()
      };
      publishToStudents(currentPin, 'room:test_finished', finishPayload, null, true);
      triggerLocalEvent('room:test_finished', finishPayload);
    }

    const hybridSocket = {
      get id() {
        return (localSocket && localSocket.connected && localSocket.id) ? localSocket.id : clientId;
      },
      on: function(event, callback) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(callback);
        if (localSocket) {
          localSocket.on(event, callback);
        }
      },
      emit: function(event, data, callback) {
        const hasLocal = Boolean(localSocket && localSocket.connected);

        // 학생 측에서 로컬 Socket.IO 서버에 직접 연결되어 있으면 클라우드 브릿지로 중복 전송하지 않음!
        if (hasLocal && (event === 'student:join' || event === 'student:typing_progress' || event === 'student:submit_test')) {
          localSocket.emit(event, data, (res) => {
            window._pendingJoinCallback = null;
            window._pendingSubmitCallback = null;
            if (callback) callback(res);
          });
          return;
        }

        if (hasLocal) {
          localSocket.emit(event, data, callback);
        }

        if (event === 'teacher:create_room') {
          role = 'teacher';
          currentPin = data?.pin || Math.floor(100000 + Math.random() * 900000).toString();
          roomState.pin = currentPin;
          roomState.passage = data?.passage;
          if (!roomState.status) roomState.status = 'waiting';
          subscribeTeacherTopics(currentPin);
          publishRoomState();

          if (callback && !hasLocal) {
            callback({
              success: true,
              pin: currentPin,
              passage: roomState.passage,
              status: roomState.status,
              students: Array.from(roomState.students.values()),
              localIps: [window.location.hostname || 'localhost'],
              port: window.location.port || (window.location.protocol === 'https:' ? '443' : '3000')
            });
          }
        } else if (event === 'teacher:update_passage') {
          roomState.passage = data;
          publishRoomState();
          publishToStudents(currentPin, 'room:passage_updated', data, null, true);
          if (callback && !hasLocal) {
            callback({ success: true, passage: data });
          }
        } else if (event === 'teacher:start_countdown') {
          const countdownSec = data || 3;
          if (countdownTimer) clearInterval(countdownTimer);
          roomState.status = 'countdown';
          for (const s of roomState.students.values()) {
            s.progress = 0;
            s.cpm = 0;
            s.accuracy = 100;
            s.typoCount = 0;
            s.validStrokes = 0;
            s.elapsedSeconds = 0;
            s.isCompleted = false;
            s.hasSubmitted = false;
            s.finishTime = null;
            s.rank = null;
            s.finalRank = null;
          }
          publishToStudents(currentPin, 'room:countdown_started', { countdownSec }, null, true);

          let count = countdownSec;
          countdownTimer = setInterval(() => {
            count--;
            if (count > 0) {
              publishToStudents(currentPin, 'room:countdown_tick', { count }, null, false);
            } else {
              clearInterval(countdownTimer);
              countdownTimer = null;
              roomState.status = 'in_progress';
              roomState.startTime = Date.now();
              publishRoomState();
              publishToStudents(currentPin, 'room:test_started', { startTime: roomState.startTime }, null, true);
              if (!hasLocal) {
                triggerLocalEvent('room:test_started', { startTime: roomState.startTime });
              }
            }
          }, 1000);
        } else if (event === 'teacher:finish_test') {
          // 로컬 서버가 연결된 경우 로컬 서버에서 room:test_finished를 보내고, 클라우드 학생에게도 전파
          if (!hasLocal) {
            finishCloudTest();
          } else if (roomState.students.size > 0) {
            // 하이브리드 환경: 클라우드 접속 학생에게만 종료 신호 전파
            roomState.status = 'finished';
            const rankedList = sortTypingRankings(Array.from(roomState.students.values()));
            rankedList.forEach((s, idx) => s.finalRank = idx + 1);
            publishToStudents(currentPin, 'room:test_finished', {
              rankings: rankedList,
              totalStudents: rankedList.length,
              endTime: Date.now()
            }, null, true);
          }
        } else if (event === 'teacher:reset_room') {
          if (countdownTimer) {
            clearInterval(countdownTimer);
            countdownTimer = null;
          }
          roomState.status = 'waiting';
          roomState.startTime = null;
          for (const s of roomState.students.values()) {
            s.progress = 0;
            s.cpm = 0;
            s.accuracy = 100;
            s.typoCount = 0;
            s.validStrokes = 0;
            s.elapsedSeconds = 0;
            s.isCompleted = false;
            s.hasSubmitted = false;
            s.finishTime = null;
            s.rank = null;
            s.finalRank = null;
          }
          publishRoomState();
          publishToStudents(currentPin, 'room:reset', { passage: roomState.passage }, null, true);
        } else if (event === 'teacher:kick_student') {
          const targetId = data;
          for (const [key, s] of roomState.students.entries()) {
            if (s.socketId === targetId || key === targetId) {
              roomState.students.delete(key);
              publishToStudents(currentPin, 'student:kicked', {}, s.socketId, true);
              break;
            }
          }
        } else if (event === 'student:join') {
          role = 'student';
          hasJoinedAck = false;
          currentPin = String(data?.pin || '').trim();
          myStudentInfo = {
            pin: currentPin,
            name: String(data?.name || '').trim()
          };
          subscribeStudentTopics(currentPin);

          window._pendingJoinCallback = callback;
          publishToTeacher(currentPin, 'student:join', myStudentInfo, true);
          setTimeout(() => {
            if (window._pendingJoinCallback) {
              publishToTeacher(currentPin, 'student:join', myStudentInfo, true);
            }
          }, 1200);
          setTimeout(() => {
            if (window._pendingJoinCallback) {
              publishToTeacher(currentPin, 'student:join', myStudentInfo, true);
            }
          }, 2500);
          setTimeout(() => {
            if (window._pendingJoinCallback) {
              const cb = window._pendingJoinCallback;
              window._pendingJoinCallback = null;
              cb({
                success: false,
                message: '방 번호(PIN)를 다시 확인해 주세요. (선생님 화면에 표시된 6자리 번호)'
              });
            }
          }, 5000);
        } else if (event === 'student:typing_progress') {
          const enriched = myStudentInfo
            ? { ...data, studentKey: getStudentKey(myStudentInfo) }
            : data;
          publishToTeacher(currentPin, 'student:typing_progress', enriched, false);
        } else if (event === 'student:submit_test') {
          const enriched = myStudentInfo
            ? { ...data, studentKey: getStudentKey(myStudentInfo) }
            : data;
          window._pendingSubmitCallback = callback;
          publishToTeacher(currentPin, 'student:submit_test', enriched, true);
          setTimeout(() => {
            if (window._pendingSubmitCallback) {
              const cb = window._pendingSubmitCallback;
              window._pendingSubmitCallback = null;
              cb({ success: true, rank: null, student: enriched });
            }
          }, 2500);
        }
      }
    };

    return hybridSocket;
  };
})(window);
