import express from 'express';
import bcrypt from 'bcryptjs';
import { requireAuth, requirePermission } from '../../core/auth.js';
import { audit } from '../../core/audit.js';
import { clock } from '../../core/clock.js';
import { withTransaction } from '../../core/db.js';
import { badRequest, conflict, notFound } from '../../core/errors.js';

const asyncHandler=(fn)=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const roles=['STUDENT','OPERATOR','MANAGER','ADMIN'];
const roleRank={STUDENT:1,OPERATOR:2,MANAGER:3,ADMIN:4};

export function createAdminRouter(){
  const router=express.Router();

  router.post('/accounts',requireAuth,requirePermission('MANAGE_ACCOUNTS'),asyncHandler(async(req,res)=>{
    const username=String(req.body?.username||'').trim();
    const fullName=String(req.body?.full_name||'').trim();
    const password=String(req.body?.password||'');
    const roleCode=String(req.body?.role||'').toUpperCase();
    if(!username||!fullName||password.length<6||!roles.includes(roleCode))throw badRequest('INVALID_ACCOUNT','Nhập username, họ tên, mật khẩu tối thiểu 6 ký tự và vai trò hợp lệ.');
    const passwordHash=await bcrypt.hash(password,10);
    const created=await withTransaction(async tx=>{
      if(roleCode==='ADMIN')await tx.query(`SELECT id FROM roles WHERE code='ADMIN' FOR UPDATE`);
      const {rows}=await tx.query(`INSERT INTO users(username,password_hash,full_name,status,token_version,no_show_strikes,created_at) VALUES($1,$2,$3,'ACTIVE',0,0,$4) RETURNING id,username,full_name,status,token_version,created_at`,[username,passwordHash,fullName,clock.now()]);
      const role=await tx.query(`SELECT id FROM roles WHERE code=$1`,[roleCode]);
      if(!role.rows[0])throw badRequest('INVALID_ROLE','Vai trò không hợp lệ.');
      await tx.query(`INSERT INTO user_roles(user_id,role_id,granted_by,granted_at,revoked_at) VALUES($1,$2,$3,$4,NULL)`,[rows[0].id,role.rows[0].id,req.user.id,clock.now()]);
      await audit.write({actorId:req.user.id,action:'USER_CREATED',entityType:'USER',entityId:rows[0].id,after:{username,full_name:fullName,role:roleCode}},tx);
      return {...rows[0],roles:[roleCode]};
    });
    res.status(201).json({user:created});
  }));

  router.post('/accounts/:id/role',requireAuth,requirePermission('MANAGE_ACCOUNTS'),asyncHandler(async(req,res)=>{
    const roleCode=String(req.body?.role||'').toUpperCase();
    if(!roles.includes(roleCode))throw badRequest('INVALID_ROLE','Vai trò không hợp lệ.');
    const updated=await withTransaction(async tx=>{
      await tx.query(`SELECT id FROM roles WHERE code='ADMIN' FOR UPDATE`);
      const target=await tx.query(`SELECT id,username,full_name,token_version FROM users WHERE id=$1 FOR UPDATE`,[req.params.id]);
      if(!target.rows[0])throw notFound('USER_NOT_FOUND','Không tìm thấy tài khoản.');
      const current=await tx.query(`SELECT r.id,r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=$1 AND ur.revoked_at IS NULL FOR UPDATE OF ur`,[req.params.id]);
      const currentRole=current.rows.reduce((best,row)=>roleRank[row.code]>roleRank[best]?row.code:best,'STUDENT');
      if(target.rows[0].id===req.user.id&&roleRank[roleCode]<roleRank[currentRole])throw badRequest('SELF_DEMOTION_FORBIDDEN','Không thể tự hạ quyền của chính mình.');
      if(current.rows.length===1&&currentRole===roleCode)return {...target.rows[0],roles:[roleCode]};
      if(currentRole==='ADMIN'&&roleCode!=='ADMIN'){
        const admins=await tx.query(`SELECT count(DISTINCT ur.user_id)::int count FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.code='ADMIN' AND ur.revoked_at IS NULL`);
        if(admins.rows[0].count<=1)throw conflict('LAST_ADMIN','Không thể hạ quyền ADMIN cuối cùng.');
      }
      const role=await tx.query(`SELECT id FROM roles WHERE code=$1`,[roleCode]);
      if(!role.rows[0])throw badRequest('INVALID_ROLE','Vai trò không hợp lệ.');
      const now=clock.now();
      await tx.query(`UPDATE user_roles SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL`,[target.rows[0].id,now]);
      await tx.query(`INSERT INTO user_roles(user_id,role_id,granted_by,granted_at,revoked_at) VALUES($1,$2,$3,$4,NULL)`,[target.rows[0].id,role.rows[0].id,req.user.id,now]);
      await tx.query(`UPDATE users SET token_version=token_version+1 WHERE id=$1`,[target.rows[0].id]);
      await audit.write({actorId:req.user.id,action:'USER_ROLE_CHANGED',entityType:'USER',entityId:target.rows[0].id,before:{roles:current.rows.map(row=>row.code)},after:{role:roleCode}},tx);
      return {...target.rows[0],token_version:target.rows[0].token_version+1,roles:[roleCode]};
    });
    res.json({user:updated});
  }));

  router.post('/config/hubs/:id/publish',requireAuth,requirePermission('MANAGE_CONFIG'),asyncHandler(async(req,res)=>{
    const result=await withTransaction(async tx=>{
      const hub=await tx.query(`SELECT id,code FROM hubs WHERE id=$1 FOR UPDATE`,[req.params.id]);
      if(!hub.rows[0])throw notFound('HUB_NOT_FOUND','Không tìm thấy Hub.');
      const active=await tx.query(`SELECT * FROM hub_configs WHERE hub_id=$1 AND is_active=true FOR UPDATE`,[req.params.id]);
      const old=active.rows[0];
      const total=Number(req.body?.total_slots),min=Number(req.body?.min_stock),max=Number(req.body?.max_stock);
      const warn=Number(req.body?.occupancy_warn),crit=Number(req.body?.occupancy_crit);
      if(![total,min,max].every(Number.isInteger)||min<0||min>max||max>total||!(warn>0&&warn<crit&&crit<=1))throw badRequest('INVALID_HUB_CONFIG','Cấu hình không hợp lệ: cần min_stock ≤ max_stock ≤ total_slots và 0 < occupancy_warn < occupancy_crit ≤ 1.');
      const usage=await tx.query(`SELECT count(*)::int count FROM parking_slots ps WHERE ps.hub_id=$1 AND (ps.status='OCCUPIED' OR EXISTS (SELECT 1 FROM resource_holds rh WHERE rh.resource_type='SLOT' AND rh.resource_id=ps.id AND rh.status='ACTIVE'))`,[req.params.id]);
      if(total<usage.rows[0].count)throw conflict('HUB_CAPACITY_IN_USE','total_slots không thể nhỏ hơn số ô đang OCCUPIED hoặc có hold ACTIVE.');
      const now=clock.now();
      if(old)await tx.query(`UPDATE hub_configs SET is_active=false WHERE id=$1`,[old.id]);
      const version=(Number(old?.version)||0)+1;
      const maxVehicles=Math.max(max,Math.min(Number(old?.max_vehicles)||total,total));
      const created=await tx.query(`INSERT INTO hub_configs(hub_id,version,total_slots,min_stock,max_stock,max_vehicles,occupancy_warn,occupancy_crit,is_active,published_at,published_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10) RETURNING *`,[req.params.id,version,total,min,max,maxVehicles,warn,crit,now,req.user.id]);
      await audit.write({actorId:req.user.id,action:'HUB_CONFIG_PUBLISHED',entityType:'HUB_CONFIG',entityId:created.rows[0].id,before:old||null,after:created.rows[0],note:`Publish version ${version}`},tx);
      return created.rows[0];
    });
    res.json({config:result});
  }));

  return router;
}