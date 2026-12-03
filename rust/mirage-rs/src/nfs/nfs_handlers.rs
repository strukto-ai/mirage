// Adapted from nfsserve 0.11.0.
// https://github.com/huggingface/nfsserve/tree/af4f1176dd709847f3dda4f1a7cd093edaadde63/src
// Licensed under BSD-3-Clause. See licenses/third_party/nfsserve.txt.
#![allow(clippy::upper_case_acronyms)]

use std::io::{Read, Write};

use num_derive::{FromPrimitive, ToPrimitive};
use num_traits::cast::FromPrimitive;

use super::context::RPCContext;
use super::nfs;
use super::rpc::*;
use super::xdr::*;

#[allow(non_camel_case_types)]
#[allow(clippy::upper_case_acronyms)]
#[derive(Copy, Clone, Debug, FromPrimitive, ToPrimitive)]
enum NFSProgram {
    NFSPROC3_NULL = 0,
    NFSPROC3_GETATTR = 1,
    NFSPROC3_SETATTR = 2,
    NFSPROC3_LOOKUP = 3,
    NFSPROC3_ACCESS = 4,
    NFSPROC3_READLINK = 5,
    NFSPROC3_READ = 6,
    NFSPROC3_WRITE = 7,
    NFSPROC3_CREATE = 8,
    NFSPROC3_MKDIR = 9,
    NFSPROC3_SYMLINK = 10,
    NFSPROC3_MKNOD = 11,
    NFSPROC3_REMOVE = 12,
    NFSPROC3_RMDIR = 13,
    NFSPROC3_RENAME = 14,
    NFSPROC3_LINK = 15,
    NFSPROC3_READDIR = 16,
    NFSPROC3_READDIRPLUS = 17,
    NFSPROC3_FSSTAT = 18,
    NFSPROC3_FSINFO = 19,
    NFSPROC3_PATHCONF = 20,
    NFSPROC3_COMMIT = 21,
    INVALID = 22,
}

/// Dispatches the NFS version 3 procedures (RFC 1813, section 3).
pub async fn handle_nfs(
    xid: u32,
    call: call_body,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    if call.vers != nfs::VERSION {
        prog_mismatch_reply_message(xid, nfs::VERSION).serialize(output)?;
        return Ok(());
    }
    let prog = NFSProgram::from_u32(call.proc).unwrap_or(NFSProgram::INVALID);

    match prog {
        NFSProgram::NFSPROC3_NULL => accepted(xid, accept_body::SUCCESS).serialize(output)?,
        NFSProgram::NFSPROC3_GETATTR => nfsproc3_getattr(xid, input, output, context).await?,
        NFSProgram::NFSPROC3_LOOKUP => nfsproc3_lookup(xid, input, output, context).await?,
        NFSProgram::NFSPROC3_READ => nfsproc3_read(xid, input, output, context).await?,
        NFSProgram::NFSPROC3_FSINFO => nfsproc3_fsinfo(xid, input, output, context).await?,
        NFSProgram::NFSPROC3_ACCESS => nfsproc3_access(xid, input, output, context).await?,
        NFSProgram::NFSPROC3_PATHCONF => nfsproc3_pathconf(xid, input, output, context).await?,
        NFSProgram::NFSPROC3_FSSTAT => nfsproc3_fsstat(xid, input, output, context).await?,
        NFSProgram::NFSPROC3_READDIR | NFSProgram::NFSPROC3_READDIRPLUS => {
            let plus = matches!(prog, NFSProgram::NFSPROC3_READDIRPLUS);
            nfsproc3_readdir(xid, input, output, context, plus).await?;
        }
        NFSProgram::NFSPROC3_SETATTR
        | NFSProgram::NFSPROC3_WRITE
        | NFSProgram::NFSPROC3_CREATE
        | NFSProgram::NFSPROC3_MKDIR
        | NFSProgram::NFSPROC3_SYMLINK
        | NFSProgram::NFSPROC3_REMOVE
        | NFSProgram::NFSPROC3_RMDIR => nfsproc3_read_only(xid, 1, output)?,
        NFSProgram::NFSPROC3_RENAME => nfsproc3_read_only(xid, 2, output)?,
        NFSProgram::NFSPROC3_READLINK => nfsproc3_readlink(xid, input, output, context).await?,
        _ => {
            accepted(xid, accept_body::PROC_UNAVAIL).serialize(output)?;
        }
    }
    Ok(())
}

fn write_status(xid: u32, stat: nfs::nfsstat3, output: &mut impl Write) -> std::io::Result<()> {
    accepted(xid, accept_body::SUCCESS).serialize(output)?;
    stat.serialize(output)
}

pub async fn nfsproc3_getattr(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    let mut handle = nfs::nfs_fh3::default();
    handle.deserialize(input)?;

    let id = context.vfs.fh_to_id(&handle);
    if let Err(stat) = id {
        write_status(xid, stat, output)?;
        return Ok(());
    }
    let id = id.unwrap();
    match context.vfs.getattr(id).await {
        Ok(fh) => {
            write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
            fh.serialize(output)?;
        }
        Err(stat) => {
            write_status(xid, stat, output)?;
        }
    }
    Ok(())
}

pub async fn nfsproc3_lookup(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    let mut dirops = nfs::diropargs3::default();
    dirops.deserialize(input)?;

    let dirid = context.vfs.fh_to_id(&dirops.dir);
    if let Err(stat) = dirid {
        write_status(xid, stat, output)?;
        nfs::post_op_attr::Void.serialize(output)?;
        return Ok(());
    }
    let dirid = dirid.unwrap();

    let dir_attr = context.vfs.post_op_attr(dirid).await;
    match context.vfs.lookup(dirid, &dirops.name).await {
        Ok(fid) => {
            let obj_attr = context.vfs.post_op_attr(fid).await;

            write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
            context.vfs.id_to_fh(fid).serialize(output)?;
            obj_attr.serialize(output)?;
            dir_attr.serialize(output)?;
        }
        Err(stat) => {
            write_status(xid, stat, output)?;
            dir_attr.serialize(output)?;
        }
    }
    Ok(())
}

#[allow(non_camel_case_types)]
#[derive(Debug, Default)]
struct READ3args {
    file: nfs::nfs_fh3,
    offset: nfs::offset3,
    count: nfs::count3,
}
xdr_struct!(READ3args, file, offset, count);

#[allow(non_camel_case_types)]
#[derive(Debug, Default)]
struct READ3resok {
    file_attributes: nfs::post_op_attr,
    count: nfs::count3,
    eof: bool,
    data: Vec<u8>,
}
xdr_struct!(READ3resok, file_attributes, count, eof, data);

pub async fn nfsproc3_read(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    let mut args = READ3args::default();
    args.deserialize(input)?;

    let id = context.vfs.fh_to_id(&args.file);
    if let Err(stat) = id {
        write_status(xid, stat, output)?;
        nfs::post_op_attr::Void.serialize(output)?;
        return Ok(());
    }
    let id = id.unwrap();

    let obj_attr = context.vfs.post_op_attr(id).await;
    match context.vfs.read(id, args.offset, args.count).await {
        Ok((bytes, eof)) => {
            let res = READ3resok {
                file_attributes: obj_attr,
                count: bytes.len() as u32,
                eof,
                data: bytes,
            };
            write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
            res.serialize(output)?;
        }
        Err(stat) => {
            write_status(xid, stat, output)?;
            obj_attr.serialize(output)?;
        }
    }
    Ok(())
}

pub async fn nfsproc3_fsinfo(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    let mut handle = nfs::nfs_fh3::default();
    handle.deserialize(input)?;

    let id = context.vfs.fh_to_id(&handle);
    if let Err(stat) = id {
        write_status(xid, stat, output)?;
        nfs::post_op_attr::Void.serialize(output)?;
        return Ok(());
    }
    let id = id.unwrap();

    match context.vfs.fsinfo(id).await {
        Ok(fsinfo) => {
            write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
            fsinfo.serialize(output)?;
        }
        Err(stat) => {
            write_status(xid, stat, output)?;
        }
    }
    Ok(())
}

const ACCESS3_READ: u32 = 0x0001;
const ACCESS3_LOOKUP: u32 = 0x0002;
const ACCESS3_EXECUTE: u32 = 0x0020;

pub async fn nfsproc3_access(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    let mut handle = nfs::nfs_fh3::default();
    handle.deserialize(input)?;
    let mut access: u32 = 0;
    access.deserialize(input)?;

    let id = context.vfs.fh_to_id(&handle);
    if let Err(stat) = id {
        write_status(xid, stat, output)?;
        nfs::post_op_attr::Void.serialize(output)?;
        return Ok(());
    }
    let id = id.unwrap();

    let obj_attr = context.vfs.post_op_attr(id).await;
    access &= ACCESS3_READ | ACCESS3_LOOKUP | ACCESS3_EXECUTE;
    write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
    obj_attr.serialize(output)?;
    access.serialize(output)?;
    Ok(())
}

#[allow(non_camel_case_types)]
#[derive(Debug, Default)]
struct PATHCONF3resok {
    obj_attributes: nfs::post_op_attr,
    linkmax: u32,
    name_max: u32,
    no_trunc: bool,
    chown_restricted: bool,
    case_insensitive: bool,
    case_preserving: bool,
}
xdr_struct!(
    PATHCONF3resok,
    obj_attributes,
    linkmax,
    name_max,
    no_trunc,
    chown_restricted,
    case_insensitive,
    case_preserving
);

pub async fn nfsproc3_pathconf(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    let mut handle = nfs::nfs_fh3::default();
    handle.deserialize(input)?;

    let id = context.vfs.fh_to_id(&handle);
    if let Err(stat) = id {
        write_status(xid, stat, output)?;
        nfs::post_op_attr::Void.serialize(output)?;
        return Ok(());
    }
    let id = id.unwrap();

    let obj_attr = context.vfs.post_op_attr(id).await;
    let res = PATHCONF3resok {
        obj_attributes: obj_attr,
        linkmax: 0,
        name_max: 32768,
        no_trunc: true,
        chown_restricted: true,
        case_insensitive: false,
        case_preserving: true,
    };
    write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
    res.serialize(output)?;
    Ok(())
}

#[allow(non_camel_case_types)]
#[derive(Debug, Default)]
struct FSSTAT3resok {
    obj_attributes: nfs::post_op_attr,
    tbytes: nfs::size3,
    fbytes: nfs::size3,
    abytes: nfs::size3,
    tfiles: nfs::size3,
    ffiles: nfs::size3,
    afiles: nfs::size3,
    invarsec: u32,
}
xdr_struct!(
    FSSTAT3resok,
    obj_attributes,
    tbytes,
    fbytes,
    abytes,
    tfiles,
    ffiles,
    afiles,
    invarsec
);

pub async fn nfsproc3_fsstat(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    let mut handle = nfs::nfs_fh3::default();
    handle.deserialize(input)?;
    let id = context.vfs.fh_to_id(&handle);
    if let Err(stat) = id {
        write_status(xid, stat, output)?;
        nfs::post_op_attr::Void.serialize(output)?;
        return Ok(());
    }
    let id = id.unwrap();

    let obj_attr = context.vfs.post_op_attr(id).await;
    let res = FSSTAT3resok {
        obj_attributes: obj_attr,
        tbytes: 1024 * 1024 * 1024 * 1024,
        fbytes: 1024 * 1024 * 1024 * 1024,
        abytes: 1024 * 1024 * 1024 * 1024,
        tfiles: 1024 * 1024 * 1024,
        ffiles: 1024 * 1024 * 1024,
        afiles: 1024 * 1024 * 1024,
        invarsec: u32::MAX,
    };
    write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
    res.serialize(output)?;
    Ok(())
}

#[allow(non_camel_case_types)]
#[derive(Debug, Default)]
struct entry3 {
    fileid: nfs::fileid3,
    name: nfs::filename3,
    cookie: nfs::cookie3,
}
xdr_struct!(entry3, fileid, name, cookie);

#[allow(non_camel_case_types)]
#[derive(Debug, Default)]
struct READDIR3args {
    dir: nfs::nfs_fh3,
    cookie: nfs::cookie3,
    cookieverf: nfs::cookieverf3,
    dircount: nfs::count3,
}
xdr_struct!(READDIR3args, dir, cookie, cookieverf, dircount);

async fn nfsproc3_readdir(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
    plus: bool,
) -> std::io::Result<()> {
    let mut args = READDIR3args::default();
    args.deserialize(input)?;
    let mut maxcount = args.dircount;
    if plus {
        maxcount.deserialize(input)?;
    }
    let dirid = match context.vfs.fh_to_id(&args.dir) {
        Ok(id) => id,
        Err(stat) => {
            write_status(xid, stat, output)?;
            return nfs::post_op_attr::Void.serialize(output);
        }
    };

    // A page resumes from the name its cookie identifies, even when the
    // directory has changed since the client saw the previous verifier.
    let attr = context.vfs.post_op_attr(dirid).await;
    let verifier = match attr {
        nfs::post_op_attr::attributes(dir) => {
            (u64::from(dir.mtime.seconds) << 32 | u64::from(dir.mtime.nseconds)).to_be_bytes()
        }
        nfs::post_op_attr::Void => nfs::cookieverf3::default(),
    };
    let mut fixed = Vec::new();
    attr.serialize(&mut fixed)?;
    verifier.serialize(&mut fixed)?;
    // Reserve the terminating list pointer and EOF flag in both replies.
    let body_limit = (maxcount.min(super::host::TRANSFER) as usize).saturating_sub(fixed.len() + 8);
    let mut dir_bytes = args.dircount.min(super::host::TRANSFER) as usize;
    let page = match context
        .vfs
        .readdir(dirid, args.cookie, dir_bytes / 16)
        .await
    {
        Ok(page) => page,
        Err(stat) => {
            write_status(xid, stat, output)?;
            return attr.serialize(output);
        }
    };
    let mut body = Vec::new();
    let mut eof = page.end;
    for entry in page.entries {
        if plus {
            // READDIRPLUS also limits the file ID, length-prefixed name and
            // cookie. Its dircount excludes padding, attributes and handles.
            let name_bytes = 8 + 4 + entry.name.len() + 8;
            if name_bytes > dir_bytes {
                eof = false;
                break;
            }
            dir_bytes -= name_bytes;
        }
        let start = body.len();
        true.serialize(&mut body)?;
        entry3 {
            fileid: entry.fileid,
            name: entry.name,
            cookie: entry.fileid,
        }
        .serialize(&mut body)?;
        if plus {
            nfs::post_op_attr::attributes(entry.attr).serialize(&mut body)?;
            nfs::post_op_fh3::handle(context.vfs.id_to_fh(entry.fileid)).serialize(&mut body)?;
        }
        if body.len() > body_limit {
            body.truncate(start);
            eof = false;
            break;
        }
    }
    if body.is_empty() && !eof {
        write_status(xid, nfs::nfsstat3::NFS3ERR_TOOSMALL, output)?;
        return attr.serialize(output);
    }
    write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
    output.write_all(&fixed)?;
    output.write_all(&body)?;
    false.serialize(output)?;
    eof.serialize(output)
}

/// The procedures that change the export (SETATTR, WRITE, CREATE, MKDIR,
/// SYMLINK, REMOVE, RMDIR, RENAME): the export is read-only, so each
/// answers NFS3ERR_ROFS and its failure's empty wcc_data, without reading
/// its arguments. RENAME's carries two, the source and target directories'.
pub fn nfsproc3_read_only(xid: u32, dirs: usize, output: &mut impl Write) -> std::io::Result<()> {
    write_status(xid, nfs::nfsstat3::NFS3ERR_ROFS, output)?;
    for _ in 0..dirs {
        nfs::wcc_data::default().serialize(output)?;
    }
    Ok(())
}

pub async fn nfsproc3_readlink(
    xid: u32,
    input: &mut impl Read,
    output: &mut impl Write,
    context: &RPCContext,
) -> std::io::Result<()> {
    let mut handle = nfs::nfs_fh3::default();
    handle.deserialize(input)?;

    let id = context.vfs.fh_to_id(&handle);
    if let Err(stat) = id {
        write_status(xid, stat, output)?;
        return Ok(());
    }
    let id = id.unwrap();
    // if the id does not exist, we fail
    let symlink_attr = match context.vfs.getattr(id).await {
        Ok(v) => nfs::post_op_attr::attributes(v),
        Err(stat) => {
            write_status(xid, stat, output)?;
            nfs::post_op_attr::Void.serialize(output)?;
            return Ok(());
        }
    };
    match context.vfs.readlink(id).await {
        Ok(path) => {
            write_status(xid, nfs::nfsstat3::NFS3_OK, output)?;
            symlink_attr.serialize(output)?;
            path.serialize(output)?;
        }
        Err(stat) => {
            // failed to read link
            // retry with failure and the post_op_attr
            write_status(xid, stat, output)?;
            symlink_attr.serialize(output)?;
        }
    }
    Ok(())
}
